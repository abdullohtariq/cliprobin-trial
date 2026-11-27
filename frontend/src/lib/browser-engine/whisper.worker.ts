import { env, pipeline, type AutomaticSpeechRecognitionPipeline } from "@huggingface/transformers";

// Never try to load local filesystem models in browser worker
env.allowLocalModels = false;
env.useBrowserCache = true;

const MODEL_ID = "onnx-community/whisper-tiny";

let transcriberPromise: Promise<AutomaticSpeechRecognitionPipeline> | null = null;

interface TranscribeRequest {
  type: "transcribe";
  audio: Float32Array;
  duration: number;
}

async function getTranscriber(onProgress: (progress: number, step: string) => void) {
  if (!transcriberPromise) {
    transcriberPromise = (async () => {
      const hasWebGpu = typeof navigator !== "undefined" && "gpu" in navigator;
      const progressCallback = (info: { status?: string; progress?: number; file?: string }) => {
        if (info.status === "progress" && typeof info.progress === "number") {
          onProgress(
            Math.max(5, Math.min(35, Math.round(5 + info.progress * 0.3))),
            `Downloading Whisper model (${Math.round(info.progress)}%)…`,
          );
        } else if (info.status === "ready") {
          onProgress(38, "Whisper model ready, transcribing audio…");
        }
      };

      const loadPipeline = async (device: "webgpu" | "wasm") => {
        const pipe = await pipeline("automatic-speech-recognition", MODEL_ID, {
          device,
          dtype: device === "webgpu" ? { encoder_model: "fp32", decoder_model_merged: "q4" } : "q8",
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

self.addEventListener("message", async (event: MessageEvent<TranscribeRequest>) => {
  const data = event.data;
  if (!data || data.type !== "transcribe") return;

  try {
    const postProgress = (progress: number, step: string) => {
      self.postMessage({ type: "progress", progress, step });
    };

    postProgress(8, "Loading local Whisper model in browser…");
    const pipe = await getTranscriber(postProgress);

    postProgress(42, "Transcribing speech locally in browser…");
    const output = await pipe(data.audio, {
      chunk_length_s: 30,
      stride_length_s: 5,
      return_timestamps: "word",
      task: "transcribe",
    });

    const single = Array.isArray(output) ? output[0] : output;
    const rawText = typeof single?.text === "string" ? single.text.trim() : "";
    const rawChunks = Array.isArray(single?.chunks) ? single.chunks : [];

    postProgress(95, "Finalizing word timestamps…");
    self.postMessage({
      type: "result",
      text: rawText,
      chunks: rawChunks,
    });
  } catch (err) {
    self.postMessage({
      type: "error",
      error: err instanceof Error ? err.message : "Local browser transcription failed",
    });
  }
});
