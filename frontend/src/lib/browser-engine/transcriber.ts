import { ALL_FORMATS, AudioBufferSink, BlobSource, Input } from "mediabunny";
import type { TranscriptDocument, TranscriptSegment, TranscriptWord } from "./fast-interval";

const TARGET_SAMPLE_RATE = 16_000;
const DEFAULT_MAX_TRANSCRIBE_SECONDS = 15 * 60;
const SMALL_FALLBACK_MAX_BYTES = 45 * 1024 * 1024;

interface RawWhisperChunk {
  text?: string;
  timestamp?: [number | null, number | null];
}

export async function probeBrowserVideoDuration(blob: Blob): Promise<number> {
  // Fast metadata probe via streaming mediabunny first (zero full-file read)
  try {
    const input = new Input({
      formats: ALL_FORMATS,
      source: new BlobSource(blob),
    });
    try {
      const dur = await input.computeDuration();
      if (Number.isFinite(dur) && dur > 0) {
        return dur;
      }
    } finally {
      input.dispose();
    }
  } catch {
    // Fall back to HTMLVideoElement metadata probe
  }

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

function linearResampleMono(
  input: Float32Array,
  fromRate: number,
  toRate: number,
): Float32Array {
  if (fromRate === toRate || input.length === 0) return input;
  const ratio = fromRate / toRate;
  const outLength = Math.max(1, Math.round(input.length / ratio));
  const out = new Float32Array(outLength);
  for (let i = 0; i < outLength; i++) {
    const srcIdx = i * ratio;
    const low = Math.floor(srcIdx);
    const high = Math.min(input.length - 1, low + 1);
    const frac = srcIdx - low;
    out[i] = input[low] * (1 - frac) + input[high] * frac;
  }
  return out;
}

function isSilentAudio(samples: Float32Array): boolean {
  let sumSq = 0;
  const stride = Math.max(1, Math.floor(samples.length / 8000));
  let count = 0;
  for (let i = 0; i < samples.length; i += stride) {
    sumSq += samples[i] * samples[i];
    count += 1;
  }
  const rms = count > 0 ? Math.sqrt(sumSq / count) : 0;
  return rms < 1e-5;
}

/**
 * Streams ONLY [0, maxSeconds] of audio from the local video Blob via mediabunny
 * (so a 203 MB / 68-minute podcast only decodes the bounded clip window, using ~18 MB RAM).
 */
async function extractBoundedMono16kViaMediabunny(
  blob: Blob,
  maxSeconds: number,
  signal?: AbortSignal,
): Promise<{ samples: Float32Array; duration: number } | null> {
  const input = new Input({
    formats: ALL_FORMATS,
    source: new BlobSource(blob),
  });
  try {
    const audioTrack = await input.getPrimaryAudioTrack();
    if (!audioTrack) {
      return null;
    }
    const canDecode = await audioTrack.canDecode();
    if (!canDecode) {
      return null;
    }

    const trackDuration = await audioTrack.computeDuration().catch(() => maxSeconds);
    const targetDuration = Math.max(0.1, Math.min(trackDuration || maxSeconds, maxSeconds));
    const maxOutSamples = Math.ceil(targetDuration * TARGET_SAMPLE_RATE);
    const output = new Float32Array(maxOutSamples);
    let writePos = 0;
    let lastTimestamp = 0;

    const sink = new AudioBufferSink(audioTrack);
    for await (const wrapped of sink.buffers(0, targetDuration)) {
      if (signal?.aborted) {
        throw new DOMException("Transcription cancelled", "AbortError");
      }
      const buf = wrapped.buffer;
      const numChannels = buf.numberOfChannels;
      const len = buf.length;
      if (numChannels === 0 || len === 0) continue;

      // Downmix chunk to mono
      const mono = new Float32Array(len);
      if (numChannels === 1) {
        mono.set(buf.getChannelData(0));
      } else {
        const ch0 = buf.getChannelData(0);
        const ch1 = buf.getChannelData(1);
        for (let i = 0; i < len; i++) {
          mono[i] = (ch0[i] + ch1[i]) * 0.5;
        }
      }

      const resampled = linearResampleMono(mono, buf.sampleRate, TARGET_SAMPLE_RATE);
      const remaining = maxOutSamples - writePos;
      if (remaining <= 0) break;
      const toCopy = Math.min(remaining, resampled.length);
      output.set(resampled.subarray(0, toCopy), writePos);
      writePos += toCopy;
      lastTimestamp = wrapped.timestamp + wrapped.duration;
      if (writePos >= maxOutSamples) break;
    }

    if (writePos < TARGET_SAMPLE_RATE * 0.1) {
      return null;
    }
    const trimmed = output.subarray(0, writePos);
    if (isSilentAudio(trimmed)) {
      return null;
    }
    return {
      samples: new Float32Array(trimmed),
      duration: Math.min(targetDuration, Math.max(writePos / TARGET_SAMPLE_RATE, lastTimestamp)),
    };
  } finally {
    input.dispose();
  }
}

/**
 * Fallback audio decoder for small files in formats not supported by mediabunny.
 */
async function extractMono16kFallback(
  blob: Blob,
  maxSeconds: number,
): Promise<{ samples: Float32Array; duration: number } | null> {
  if (blob.size > SMALL_FALLBACK_MAX_BYTES) {
    return null;
  }
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return null;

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
  if (isSilentAudio(samples)) {
    return null;
  }
  return { samples: new Float32Array(samples), duration: targetDuration };
}

/**
 * Groups word-level or segment-level Whisper chunks into sentence segments
 * with word-level timings matching the desktop transcript.json schema.
 */
export function buildTranscriptSegmentsFromChunks(
  chunks: RawWhisperChunk[],
  fallbackText: string,
  durationSeconds: number,
): TranscriptSegment[] {
  const words: TranscriptWord[] = [];
  for (const chunk of chunks) {
    const rawText = (chunk.text ?? "").trim();
    if (!rawText) continue;
    const startRaw = chunk.timestamp?.[0];
    const endRaw = chunk.timestamp?.[1];
    const start =
      typeof startRaw === "number" && Number.isFinite(startRaw)
        ? Math.max(0, startRaw)
        : (words[words.length - 1]?.end ?? 0);
    const end =
      typeof endRaw === "number" && Number.isFinite(endRaw) && endRaw > start
        ? Math.min(durationSeconds || endRaw, endRaw)
        : Number((start + 0.35).toFixed(3));

    // Handle both single-word chunks (word timestamps) and multi-word chunks (segment fallback)
    const tokens = rawText.split(/\s+/).filter(Boolean);
    if (tokens.length <= 1) {
      words.push({
        word: rawText,
        start: Number(start.toFixed(3)),
        end: Number(Math.max(start + 0.05, end).toFixed(3)),
      });
    } else {
      const span = Math.max(0.1 * tokens.length, end - start);
      const step = span / tokens.length;
      for (let i = 0; i < tokens.length; i++) {
        const ws = start + i * step;
        const we = ws + step;
        words.push({
          word: tokens[i],
          start: Number(ws.toFixed(3)),
          end: Number(Math.max(ws + 0.05, we).toFixed(3)),
        });
      }
    }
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
  maxDurationSeconds?: number;
  onProgress?: (progress: number, step: string) => void;
  signal?: AbortSignal;
}): Promise<TranscriptDocument> {
  if (params.signal?.aborted) {
    throw new DOMException("Transcription cancelled", "AbortError");
  }

  const duration =
    params.durationSeconds > 0
      ? params.durationSeconds
      : await probeBrowserVideoDuration(params.sourceBlob);

  const requestedCap =
    typeof params.maxDurationSeconds === "number" && params.maxDurationSeconds > 0
      ? params.maxDurationSeconds
      : DEFAULT_MAX_TRANSCRIBE_SECONDS;
  const maxSeconds = Math.min(duration || requestedCap, requestedCap);

  params.onProgress?.(4, "Extracting bounded audio locally in browser…");
  let audioData: { samples: Float32Array; duration: number } | null = null;
  try {
    audioData = await extractBoundedMono16kViaMediabunny(params.sourceBlob, maxSeconds, params.signal);
  } catch (err) {
    if (params.signal?.aborted || (err instanceof DOMException && err.name === "AbortError")) {
      throw err;
    }
    audioData = await extractMono16kFallback(params.sourceBlob, maxSeconds);
  }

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
