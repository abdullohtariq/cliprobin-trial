import type { TranscriptDocument, TranscriptSegment, TranscriptWord } from "./fast-interval";

const TARGET_SAMPLE_RATE = 16_000;
const MAX_TRANSCRIBE_SECONDS = 30 * 60; // Keep browser RAM bounded for very long sources

interface RawWhisperChunk {
  text?: string;
  timestamp?: [number | null, number | null];
}

export async function probeBrowserVideoDuration(blob: Blob): Promise<number> {
  return new Promise((resolve) => {
    const video = document.createElement("video");
    video.preload = "metadata";
    video.muted = true;
    const url = URL.createObjectURL(blob);
    video.src = url;
    const cleanup = () => URL.revokeObjectURL(url);
    video.onloadedmetadata = () => {
      const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
      cleanup();
      resolve(dur);
    };
    video.onerror = () => {
      cleanup();
      resolve(0);
    };
  });
}

/**
 * Decodes and resamples the video's audio track to mono 16 kHz Float32Array
 * entirely inside the browser. Returns null for silent / no-audio videos.
 */
async function extractMono16kAudio(
  blob: Blob,
  maxSeconds: number,
): Promise<{ samples: Float32Array; duration: number } | null> {
  const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) {
    return null;
  }

  let arrayBuffer: ArrayBuffer;
  try {
    arrayBuffer = await blob.arrayBuffer();
  } catch {
    return null;
  }

  const audioCtx = new AudioCtx();
  let decoded: AudioBuffer;
  try {
    decoded = await audioCtx.decodeAudioData(arrayBuffer.slice(0));
  } catch {
    // Video has no audio track or unsupported audio codec — treat cleanly as silent
    await audioCtx.close().catch(() => {});
    return null;
  } finally {
    await audioCtx.close().catch(() => {});
  }

  if (decoded.numberOfChannels === 0 || decoded.duration <= 0.1) {
    return null;
  }

  const targetDuration = Math.min(decoded.duration, maxSeconds);
  const targetLength = Math.max(1, Math.ceil(targetDuration * TARGET_SAMPLE_RATE));

  const offlineCtx = new OfflineAudioContext(1, targetLength, TARGET_SAMPLE_RATE);
  const source = offlineCtx.createBufferSource();
  source.buffer = decoded;
  source.connect(offlineCtx.destination);
  source.start(0, 0, targetDuration);

  const rendered = await offlineCtx.startRendering();
  const samples = rendered.getChannelData(0);

  // Quick RMS check to detect completely silent tracks
  let sumSq = 0;
  const stride = Math.max(1, Math.floor(samples.length / 8000));
  let count = 0;
  for (let i = 0; i < samples.length; i += stride) {
    sumSq += samples[i] * samples[i];
    count += 1;
  }
  const rms = count > 0 ? Math.sqrt(sumSq / count) : 0;
  if (rms < 1e-5) {
    return null;
  }

  return { samples: new Float32Array(samples), duration: targetDuration };
}

/**
 * Groups word-level Whisper chunks into natural sentence/phrase segments
 * matching the desktop transcript.json schema.
 */
export function buildTranscriptSegmentsFromChunks(
  chunks: RawWhisperChunk[],
  fallbackText: string,
  durationSeconds: number,
): TranscriptSegment[] {
  const words: TranscriptWord[] = [];
  for (const chunk of chunks) {
    const rawWord = (chunk.text ?? "").trim();
    if (!rawWord) continue;
    const startRaw = chunk.timestamp?.[0];
    const endRaw = chunk.timestamp?.[1];
    const start = typeof startRaw === "number" && Number.isFinite(startRaw) ? Math.max(0, startRaw) : (words[words.length - 1]?.end ?? 0);
    const end =
      typeof endRaw === "number" && Number.isFinite(endRaw) && endRaw > start
        ? Math.min(durationSeconds || endRaw, endRaw)
        : Number((start + 0.35).toFixed(3));
    words.push({
      word: rawWord,
      start: Number(start.toFixed(3)),
      end: Number(Math.max(start + 0.05, end).toFixed(3)),
    });
  }

  if (words.length === 0) {
    const cleanText = fallbackText.trim();
    if (!cleanText || durationSeconds <= 0.1) return [];
    const tokens = cleanText.split(/\s+/).filter(Boolean);
    const step = durationSeconds / Math.max(1, tokens.length);
    for (let i = 0; i < tokens.length; i++) {
      words.push({
        word: tokens[i],
        start: Number((i * step).toFixed(3)),
        end: Number(((i + 1) * step).toFixed(3)),
      });
    }
  }

  const segments: TranscriptSegment[] = [];
  let bucket: TranscriptWord[] = [];

  const flushBucket = () => {
    if (bucket.length === 0) return;
    segments.push({
      start: bucket[0].start,
      end: bucket[bucket.length - 1].end,
      text: bucket.map((w) => w.word).join(" ").trim(),
      words: bucket,
    });
    bucket = [];
  };

  for (const word of words) {
    if (bucket.length > 0) {
      const gap = word.start - bucket[bucket.length - 1].end;
      const span = word.end - bucket[0].start;
      const prevEndsSentence = /[.!?؟।]$/.test(bucket[bucket.length - 1].word);
      if (gap > 0.85 || span >= 7.5 || bucket.length >= 16 || (prevEndsSentence && bucket.length >= 4)) {
        flushBucket();
      }
    }
    bucket.push(word);
  }
  flushBucket();

  return segments;
}

export async function transcribeVideoInBrowser(params: {
  sourceBlob: Blob;
  durationSeconds: number;
  onProgress?: (progress: number, step: string) => void;
  signal?: AbortSignal;
}): Promise<TranscriptDocument> {
  if (params.signal?.aborted) {
    throw new DOMException("Transcription cancelled", "AbortError");
  }

  const duration = params.durationSeconds > 0
    ? params.durationSeconds
    : await probeBrowserVideoDuration(params.sourceBlob);

  params.onProgress?.(4, "Extracting audio locally in browser…");
  const maxSeconds = Math.min(duration || MAX_TRANSCRIBE_SECONDS, MAX_TRANSCRIBE_SECONDS);
  const audioData = await extractMono16kAudio(params.sourceBlob, maxSeconds);

  if (params.signal?.aborted) {
    throw new DOMException("Transcription cancelled", "AbortError");
  }

  if (!audioData) {
    params.onProgress?.(100, "Silent video detected — ready for time-based clips");
    return {
      segments: [],
      text: "",
      language: "en",
      duration,
      covered_duration: duration,
      is_complete: true,
      has_audio: false,
    };
  }

  return new Promise<TranscriptDocument>((resolve, reject) => {
    const worker = new Worker(new URL("./whisper.worker.ts", import.meta.url), {
      type: "module",
    });

    const cleanup = () => {
      params.signal?.removeEventListener("abort", handleAbort);
      worker.terminate();
    };

    const handleAbort = () => {
      cleanup();
      reject(new DOMException("Transcription cancelled", "AbortError"));
    };

    if (params.signal) {
      if (params.signal.aborted) {
        handleAbort();
        return;
      }
      params.signal.addEventListener("abort", handleAbort, { once: true });
    }

    worker.onmessage = (event: MessageEvent) => {
      const msg = event.data as
        | { type: "progress"; progress: number; step: string }
        | { type: "result"; text: string; chunks: RawWhisperChunk[] }
        | { type: "error"; error: string };

      if (msg.type === "progress") {
        params.onProgress?.(msg.progress, msg.step);
      } else if (msg.type === "result") {
        cleanup();
        const segments = buildTranscriptSegmentsFromChunks(
          msg.chunks || [],
          msg.text || "",
          audioData.duration,
        );
        params.onProgress?.(100, "Transcription complete");
        resolve({
          segments,
          text: msg.text || segments.map((s) => s.text).join(" "),
          language: "en",
          duration: duration || audioData.duration,
          covered_duration: audioData.duration,
          is_complete: audioData.duration >= Math.max(0, duration - 1),
          has_audio: true,
        });
      } else if (msg.type === "error") {
        cleanup();
        reject(new Error(msg.error || "Browser Whisper transcription failed"));
      }
    };

    worker.onerror = (err) => {
      cleanup();
      reject(new Error(err.message || "Transcription worker crashed"));
    };

    worker.postMessage(
      {
        type: "transcribe",
        audio: audioData.samples,
        duration: audioData.duration,
      },
      [audioData.samples.buffer],
    );
  });
}
