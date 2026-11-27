import { env, pipeline, type AutomaticSpeechRecognitionPipeline } from "@huggingface/transformers";

// Never try to load local filesystem models in browser worker
env.allowLocalModels = false;
env.useBrowserCache = true;

// Timestamped variant exported with output_attentions=True for word-level timestamps
const MODEL_ID = "onnx-community/whisper-tiny_timestamped";
const SAMPLE_RATE = 16_000;
const SLICE_SECONDS = 30;

let transcriberPromise: Promise<AutomaticSpeechRecognitionPipeline> | null = null;

interface TranscribeRequest {
  type: "transcribe";
  audio: Float32Array;
  duration: number;
}

interface RawChunk {
  text?: string;
  timestamp?: [number | null, number | null];
}

function formatClock(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${String(rem).padStart(2, "0")}`;
}

async function getTranscriber(onProgress: (progress: number, step: string) => void) {
  if (!transcriberPromise) {
    transcriberPromise = (async () => {
      const hasWebGpu = typeof navigator !== "undefined" && "gpu" in navigator;
      const progressCallback = (info: { status?: string; progress?: number; file?: string }) => {
        if (info.status === "progress" && typeof info.progress === "number") {
          onProgress(
            Math.max(5, Math.min(30, Math.round(5 + info.progress * 0.25))),
            `Downloading Whisper model (${Math.round(info.progress)}%)…`,
          );
        } else if (info.status === "ready") {
          onProgress(32, "Whisper model ready, transcribing audio…");
        }
      };

      const loadPipeline = async (device: "webgpu" | "wasm") => {
        const pipe = await pipeline("automatic-speech-recognition", MODEL_ID, {
          device,
          dtype:
            device === "webgpu"
              ? { encoder_model: "fp32", decoder_model_merged: "q4" }
              : "q8",
          progress_callback: progressCallback,
        });
        return pipe as unknown as AutomaticSpeechRecognitionPipeline;
      };

      if (hasWebGpu) {
        try {
          return await loadPipeline("webgpu");
        } catch {
          // Fall back cleanly to WASM CPU execution if WebGPU adapter is unavailable
        }
      }
      return loadPipeline("wasm");
    })().catch((err) => {
      transcriberPromise = null;
      throw err;
    });
  }
  return transcriberPromise;
}

async function transcribeSlice(
  pipe: AutomaticSpeechRecognitionPipeline,
  slice: Float32Array,
  useWordTimestamps: boolean,
): Promise<{ text: string; chunks: RawChunk[]; usedWordTimestamps: boolean }> {
  const run = async (returnTimestamps: "word" | true) => {
    const output = await pipe(slice, {
      return_timestamps: returnTimestamps,
      task: "transcribe",
    });
    const single = Array.isArray(output) ? output[0] : output;
    return {
      text: typeof single?.text === "string" ? single.text.trim() : "",
      chunks: Array.isArray(single?.chunks) ? (single.chunks as RawChunk[]) : [],
    };
  };

  if (useWordTimestamps) {
    try {
      const res = await run("word");
      return { ...res, usedWordTimestamps: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/cross attention|output_attentions|timestamp/i.test(msg)) {
        const res = await run(true);
        return { ...res, usedWordTimestamps: false };
      }
      throw err;
    }
  }

  const res = await run(true);
  return { ...res, usedWordTimestamps: false };
}

self.addEventListener("message", async (event: MessageEvent<TranscribeRequest>) => {
  const data = event.data;
  if (!data || data.type !== "transcribe") return;

  try {
    const postProgress = (progress: number, step: string) => {
      self.postMessage({ type: "progress", progress, step });
    };

    postProgress(8, "Loading local Whisper model in browser…");
    const pipe = await getTranscriber(postProgress);

    const totalSamples = data.audio.length;
    const totalSeconds = Math.max(0.1, data.duration || totalSamples / SAMPLE_RATE);
    const sliceSamples = SLICE_SECONDS * SAMPLE_RATE;
    const totalSlices = Math.max(1, Math.ceil(totalSamples / sliceSamples));

    const allChunks: RawChunk[] = [];
    const textParts: string[] = [];
    let useWordTimestamps = true;

    for (let idx = 0; idx < totalSlices; idx++) {
      const startSample = idx * sliceSamples;
      const endSample = Math.min(totalSamples, startSample + sliceSamples);
      const offsetSec = startSample / SAMPLE_RATE;
      const sliceDurSec = (endSample - startSample) / SAMPLE_RATE;
      if (sliceDurSec < 0.15) break;

      const slice = data.audio.subarray(startSample, endSample);
      const pct = Math.min(94, Math.round(34 + (idx / totalSlices) * 60));
      postProgress(
        pct,
        `Transcribing locally (${formatClock(offsetSec)} / ${formatClock(totalSeconds)})…`,
      );

      const res = await transcribeSlice(pipe, slice, useWordTimestamps);
      useWordTimestamps = res.usedWordTimestamps;

      if (res.text) {
        textParts.push(res.text);
      }

      if (res.chunks.length > 0) {
        for (const chunk of res.chunks) {
          const text = (chunk.text ?? "").trim();
          if (!text) continue;
          const rawStart = chunk.timestamp?.[0];
          const rawEnd = chunk.timestamp?.[1];
          const localStart =
            typeof rawStart === "number" && Number.isFinite(rawStart) ? Math.max(0, rawStart) : 0;
          const localEnd =
            typeof rawEnd === "number" && Number.isFinite(rawEnd) && rawEnd > localStart
              ? Math.min(sliceDurSec, rawEnd)
              : Math.min(sliceDurSec, localStart + 0.4);
          allChunks.push({
            text,
            timestamp: [
              Number((offsetSec + localStart).toFixed(3)),
              Number((offsetSec + Math.max(localStart + 0.05, localEnd)).toFixed(3)),
            ],
          });
        }
      } else if (res.text) {
        allChunks.push({
          text: res.text,
          timestamp: [
            Number(offsetSec.toFixed(3)),
            Number((offsetSec + sliceDurSec).toFixed(3)),
          ],
        });
      }
    }

    postProgress(96, "Finalizing word timestamps…");
    self.postMessage({
      type: "result",
      text: textParts.join(" ").trim(),
      chunks: allChunks,
    });
  } catch (err) {
    self.postMessage({
      type: "error",
      error: err instanceof Error ? err.message : "Local browser transcription failed",
    });
  }
});
