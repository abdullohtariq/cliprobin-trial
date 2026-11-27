import { ALL_FORMATS, AudioBufferSink, BlobSource, CanvasSink, Input } from "mediabunny";
import { ArrayBufferTarget, Muxer } from "mp4-muxer";
import type { CaptionAnimation, FramingMode, TrackingMode, WatermarkPosition } from "@/src/lib/api";
import { withBasePath } from "@/src/lib/runtime";
import {
  buildCaptionChunks,
  drawCaptionOverlay,
  drawTopLineHook,
  ensureCaptionFontsLoaded,
} from "./caption-renderer";
import {
  anchorToCropX,
  computeBrowserCropTrajectory,
  computeCropGeometry,
  sampleCropXAt,
  type CropTrajectory,
} from "./face-tracker";
import type { TranscriptSegment } from "./fast-interval";

export const OUTPUT_WIDTH = 720;
export const OUTPUT_HEIGHT = 1280;
export const OUTPUT_FPS = 30;

export interface WatermarkRenderConfig {
  enabled: boolean;
  imageUrl: string | null;
  position: WatermarkPosition;
  opacity: number; // 20 - 100
}

export interface RenderClipParams {
  sourceBlob: Blob;
  clipStart: number;
  clipEnd: number;
  framingMode: FramingMode;
  trackingMode: TrackingMode;
  cropAnchorX: number;
  showSubtitles: boolean;
  captionStyle: string;
  captionAnimation: CaptionAnimation | null;
  transcriptSegments: TranscriptSegment[];
  topLine?: string;
  watermark: WatermarkRenderConfig;
  hasAudio?: boolean;
  onProgress?: (fraction: number) => void;
  signal?: AbortSignal;
}

export interface RenderClipResult {
  blob: Blob;
  appliedTrackingMode: string;
  trackingFallbackReason: string | null;
}

export function isWebCodecsSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof VideoEncoder !== "undefined" &&
    typeof VideoFrame !== "undefined"
  );
}

async function loadImage(url: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

async function loadVideoElement(blob: Blob): Promise<{ video: HTMLVideoElement; cleanup: () => void }> {
  const url = URL.createObjectURL(blob);
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";
  video.src = url;

  await new Promise<void>((resolve, reject) => {
    video.onloadeddata = () => resolve();
    video.onerror = () => reject(new Error("Could not decode the selected video file in this browser."));
  });

  return {
    video,
    cleanup: () => {
      video.pause();
      video.removeAttribute("src");
      video.load();
      URL.revokeObjectURL(url);
    },
  };
}

async function seekExact(video: HTMLVideoElement, timeSeconds: number): Promise<void> {
  const target = Math.max(0, Math.min(Math.max(0, (video.duration || timeSeconds) - 0.005), timeSeconds));
  if (Math.abs(video.currentTime - target) < 0.004 && video.readyState >= 2) {
    return;
  }
  await new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      video.removeEventListener("seeked", done);
      window.clearTimeout(timer);
      resolve();
    };
    const timer = window.setTimeout(done, 800);
    video.addEventListener("seeked", done, { once: true });
    video.currentTime = target;
  });
}

function drawRoundedClipFrame(
  ctx: CanvasRenderingContext2D,
  source: HTMLVideoElement | HTMLCanvasElement | OffscreenCanvas,
  srcWidth: number,
  srcHeight: number,
  framingMode: FramingMode,
  cropX: number,
  cropW: number,
  cropH: number,
): void {
  const vw = srcWidth || 1280;
  const vh = srcHeight || 720;

  ctx.fillStyle = "#09090b";
  ctx.fillRect(0, 0, OUTPUT_WIDTH, OUTPUT_HEIGHT);

  if (framingMode === "true_9_16") {
    ctx.drawImage(source, cropX, 0, cropW, cropH, 0, 0, OUTPUT_WIDTH, OUTPUT_HEIGHT);
    return;
  }

  const cardW = framingMode === "square_rounded" ? 660 : 672;
  const cardH = framingMode === "square_rounded" ? 660 : 378;
  const cardX = Math.round((OUTPUT_WIDTH - cardW) / 2);
  const cardY = Math.round((OUTPUT_HEIGHT - cardH) / 2);
  const radius = 28;

  ctx.save();
  ctx.beginPath();
  ctx.moveTo(cardX + radius, cardY);
  ctx.arcTo(cardX + cardW, cardY, cardX + cardW, cardY + cardH, radius);
  ctx.arcTo(cardX + cardW, cardY + cardH, cardX, cardY + cardH, radius);
  ctx.arcTo(cardX, cardY + cardH, cardX, cardY, radius);
  ctx.arcTo(cardX, cardY, cardX + cardW, cardY, radius);
  ctx.closePath();
  ctx.clip();

  if (framingMode === "square_rounded") {
    const side = Math.min(vw, vh);
    const sx = Math.round((vw - side) / 2);
    const sy = Math.round((vh - side) / 2);
    ctx.drawImage(source, sx, sy, side, side, cardX, cardY, cardW, cardH);
  } else {
    const targetAspect = cardW / cardH;
    const srcAspect = vw / vh;
    let sx = 0;
    let sy = 0;
    let sw = vw;
    let sh = vh;
    if (srcAspect > targetAspect) {
      sw = Math.round(vh * targetAspect);
      sx = Math.round((vw - sw) / 2);
    } else {
      sh = Math.round(vw / targetAspect);
      sy = Math.round((vh - sh) / 2);
    }
    ctx.drawImage(source, sx, sy, sw, sh, cardX, cardY, cardW, cardH);
  }
  ctx.restore();
}

function drawWatermarkOverlay(
  ctx: CanvasRenderingContext2D,
  img: HTMLImageElement,
  position: WatermarkPosition,
  opacity: number,
): void {
  const maxWidth = 136;
  const maxHeight = 64;
  const scale = Math.min(maxWidth / (img.naturalWidth || maxWidth), maxHeight / (img.naturalHeight || maxHeight), 1);
  const w = Math.max(24, Math.round((img.naturalWidth || maxWidth) * scale));
  const h = Math.max(24, Math.round((img.naturalHeight || maxHeight) * scale));
  const margin = 28;

  let x = OUTPUT_WIDTH - w - margin;
  let y = margin;
  if (position === "top_left") {
    x = margin;
    y = margin;
  } else if (position === "bottom_right") {
    x = OUTPUT_WIDTH - w - margin;
    y = OUTPUT_HEIGHT - h - margin;
  } else if (position === "bottom_left") {
    x = margin;
    y = OUTPUT_HEIGHT - h - margin;
  } else if (position === "center") {
    x = Math.round((OUTPUT_WIDTH - w) / 2);
    y = Math.round((OUTPUT_HEIGHT - h) / 2);
  }

  ctx.save();
  ctx.globalAlpha = Math.max(0.2, Math.min(1, opacity / 100));
  ctx.drawImage(img, x, y, w, h);
  ctx.restore();
}

async function resolveVideoEncoderConfig(): Promise<VideoEncoderConfig> {
  const candidates = [
    "avc1.4d0028", // H.264 Main Level 4.0
    "avc1.42001f", // H.264 Baseline Level 3.1
    "avc1.640028", // H.264 High Level 4.0
  ];
  for (const codec of candidates) {
    const config: VideoEncoderConfig = {
      codec,
      width: OUTPUT_WIDTH,
      height: OUTPUT_HEIGHT,
      bitrate: 3_200_000,
      framerate: OUTPUT_FPS,
      hardwareAcceleration: "prefer-hardware",
    };
    const support = await VideoEncoder.isConfigSupported(config).catch(() => ({ supported: false }));
    if (support.supported) return config;
  }
  return {
    codec: "avc1.42001f",
    width: OUTPUT_WIDTH,
    height: OUTPUT_HEIGHT,
    bitrate: 3_000_000,
    framerate: OUTPUT_FPS,
  };
}

/**
 * Extracts and resamples ONLY [clipStart, clipEnd] audio into a 48 kHz AudioBuffer
 * via mediabunny streaming (zero full-file memory allocation).
 */
async function extractClipAudioSlice(
  input: Input,
  clipStart: number,
  clipEnd: number,
  signal?: AbortSignal,
): Promise<AudioBuffer | null> {
  if (typeof AudioEncoder === "undefined" || typeof AudioData === "undefined") {
    return null;
  }
  const audioTrack = await input.getPrimaryAudioTrack();
  if (!audioTrack || !(await audioTrack.canDecode())) {
    return null;
  }

  const clipDuration = Math.max(0.1, clipEnd - clipStart);
  const targetSampleRate = 48_000;
  const sink = new AudioBufferSink(audioTrack);
  const chunks: Array<{ buffer: AudioBuffer; timestamp: number }> = [];
  let channels = 1;

  for await (const wrapped of sink.buffers(clipStart, clipEnd)) {
    if (signal?.aborted) {
      throw new DOMException("Rendering cancelled", "AbortError");
    }
    if (wrapped.buffer.length === 0) continue;
    channels = Math.min(2, Math.max(channels, wrapped.buffer.numberOfChannels));
    chunks.push({ buffer: wrapped.buffer, timestamp: wrapped.timestamp });
  }

  if (chunks.length === 0) return null;

  const totalFrames = Math.ceil(clipDuration * targetSampleRate);
  const offline = new OfflineAudioContext(channels, totalFrames, targetSampleRate);
  for (const item of chunks) {
    const src = offline.createBufferSource();
    src.buffer = item.buffer;
    src.connect(offline.destination);
    const relOffset = item.timestamp - clipStart;
    if (relOffset >= 0) {
      src.start(relOffset);
    } else {
      const skip = -relOffset;
      if (skip < item.buffer.duration) {
        src.start(0, skip);
      }
    }
  }
  return offline.startRendering();
}

async function resolveAudioEncoderConfig(
  audioBuffer: AudioBuffer | null,
): Promise<{ config: AudioEncoderConfig; sampleRate: number; channels: number } | null> {
  if (!audioBuffer || typeof AudioEncoder === "undefined" || typeof AudioData === "undefined") {
    return null;
  }
  const channels = Math.min(2, Math.max(1, audioBuffer.numberOfChannels));
  const sampleRate = audioBuffer.sampleRate;
  const config: AudioEncoderConfig = {
    codec: "mp4a.40.2",
    numberOfChannels: channels,
    sampleRate,
    bitrate: 128_000,
  };
  const support = await AudioEncoder.isConfigSupported(config).catch(() => ({ supported: false }));
  if (!support.supported) return null;
  return { config, sampleRate, channels };
}

function encodeResampledAudioBuffer(
  audioBuffer: AudioBuffer,
  sampleRate: number,
  channels: number,
  encoder: AudioEncoder,
): void {
  const chunkFrames = 1024;
  for (let offset = 0; offset < audioBuffer.length; offset += chunkFrames) {
    const count = Math.min(chunkFrames, audioBuffer.length - offset);
    const planar = new Float32Array(count * channels);
    for (let ch = 0; ch < channels; ch++) {
      const channelData = audioBuffer.getChannelData(Math.min(ch, audioBuffer.numberOfChannels - 1));
      planar.set(channelData.subarray(offset, offset + count), ch * count);
    }
    const audioData = new AudioData({
      format: "f32-planar",
      sampleRate,
      numberOfFrames: count,
      numberOfChannels: channels,
      timestamp: Math.round((offset / sampleRate) * 1_000_000),
      data: planar,
    });
    encoder.encode(audioData);
    audioData.close();
  }
}

/**
 * Renders a 720x1280 30fps H.264/AAC MP4 clip entirely locally inside the browser.
 * Uses streaming mediabunny WebCodecs VideoDecoder (fast, sequential, low RAM for 200MB-16GB videos)
 * with automatic fallback to HTMLVideoElement seeking for uncommon containers.
 */
export async function renderClipInBrowser(params: RenderClipParams): Promise<RenderClipResult> {
  if (!isWebCodecsSupported()) {
    throw new Error(
      "This browser does not support WebCodecs H.264 video encoding. Use Chrome/Edge or download the Clip Robin Desktop App for native rendering.",
    );
  }
  if (params.signal?.aborted) {
    throw new DOMException("Rendering cancelled", "AbortError");
  }

  await ensureCaptionFontsLoaded();

  const clipDuration = Math.max(0.5, params.clipEnd - params.clipStart);
  const totalFrames = Math.max(1, Math.round(clipDuration * OUTPUT_FPS));
  const frameDurationUs = Math.round(1_000_000 / OUTPUT_FPS);

  const watermarkImg = params.watermark.enabled
    ? await loadImage(params.watermark.imageUrl || withBasePath("/watermark.png"))
    : null;

  const captionChunks = params.showSubtitles
    ? buildCaptionChunks(params.transcriptSegments, params.clipStart, params.clipEnd)
    : [];

  // Open streaming mediabunny input (zero full-file RAM read)
  const input = new Input({
    formats: ALL_FORMATS,
    source: new BlobSource(params.sourceBlob),
  });

  let clipAudioBuffer: AudioBuffer | null = null;
  let videoTrack = null;
  let canStreamVideo = false;
  try {
    videoTrack = await input.getPrimaryVideoTrack();
    canStreamVideo = Boolean(videoTrack && (await videoTrack.canDecode()));
    if (params.hasAudio !== false) {
      clipAudioBuffer = await extractClipAudioSlice(
        input,
        params.clipStart,
        params.clipEnd,
        params.signal,
      ).catch(() => null);
    }
  } catch (err) {
    if (params.signal?.aborted || (err instanceof DOMException && err.name === "AbortError")) {
      input.dispose();
      throw err;
    }
    canStreamVideo = false;
  }

  // Compute framing trajectory
  let trajectory: CropTrajectory;
  const needsFaceTracking =
    params.framingMode === "true_9_16" &&
    (params.trackingMode === "cuts" || params.trackingMode === "follow");

  let fallbackVideoHandle: { video: HTMLVideoElement; cleanup: () => void } | null = null;
  try {
    if (needsFaceTracking || !canStreamVideo) {
      fallbackVideoHandle = await loadVideoElement(params.sourceBlob);
      trajectory = await computeBrowserCropTrajectory({
        video: fallbackVideoHandle.video,
        clipStart: params.clipStart,
        clipEnd: params.clipEnd,
        trackingMode: params.framingMode === "true_9_16" ? params.trackingMode : "locked",
        cropAnchorX: params.cropAnchorX,
        signal: params.signal,
      });
    } else {
      const srcW = videoTrack?.displayWidth || 1280;
      const srcH = videoTrack?.displayHeight || 720;
      const geom = computeCropGeometry(srcW, srcH);
      const defaultX = anchorToCropX(geom.sourceWidth, geom.cropWidth, params.cropAnchorX);
      trajectory = {
        ...geom,
        requestedMode: "locked",
        appliedMode: "locked",
        fallbackReason: null,
        cropAnchorX: params.cropAnchorX,
        defaultX,
        keyframes: [[0, defaultX]],
      };
    }

    const audioSetup = await resolveAudioEncoderConfig(clipAudioBuffer);
    const videoConfig = await resolveVideoEncoderConfig();

    const target = new ArrayBufferTarget();
    const muxer = new Muxer({
      target,
      video: {
        codec: "avc",
        width: OUTPUT_WIDTH,
        height: OUTPUT_HEIGHT,
      },
      ...(audioSetup
        ? {
            audio: {
              codec: "aac",
              numberOfChannels: audioSetup.channels,
              sampleRate: audioSetup.sampleRate,
            },
          }
        : {}),
      fastStart: "in-memory",
    });

    let encoderError: Error | null = null;
    const videoEncoder = new VideoEncoder({
      output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
      error: (err) => {
        encoderError = err instanceof Error ? err : new Error(String(err));
      },
    });
    videoEncoder.configure(videoConfig);

    let audioEncoder: AudioEncoder | null = null;
    if (audioSetup) {
      audioEncoder = new AudioEncoder({
        output: (chunk, meta) => muxer.addAudioChunk(chunk, meta),
        error: (err) => {
          encoderError = err instanceof Error ? err : new Error(String(err));
        },
      });
      audioEncoder.configure(audioSetup.config);
    }

    const canvas = document.createElement("canvas");
    canvas.width = OUTPUT_WIDTH;
    canvas.height = OUTPUT_HEIGHT;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("Could not acquire Canvas 2D context for rendering.");
    }

    const encodeCompositedFrame = async (
      frameIdx: number,
      sourceCanvasOrVideo: HTMLVideoElement | HTMLCanvasElement | OffscreenCanvas,
      srcW: number,
      srcH: number,
    ) => {
      if (params.signal?.aborted) {
        videoEncoder.close();
        audioEncoder?.close();
        throw new DOMException("Rendering cancelled", "AbortError");
      }
      if (encoderError) throw encoderError;

      const relTime = frameIdx / OUTPUT_FPS;
      const cropX = sampleCropXAt(trajectory, relTime);
      drawRoundedClipFrame(
        ctx,
        sourceCanvasOrVideo,
        srcW,
        srcH,
        params.framingMode,
        cropX,
        trajectory.cropWidth,
        trajectory.cropHeight,
      );

      if (params.showSubtitles && captionChunks.length > 0) {
        drawCaptionOverlay(ctx, {
          chunks: captionChunks,
          timeSeconds: relTime,
          styleId: params.captionStyle,
          animation: params.captionAnimation,
          framingMode: params.framingMode,
          canvasWidth: OUTPUT_WIDTH,
          canvasHeight: OUTPUT_HEIGHT,
        });
      }

      if (params.topLine?.trim()) {
        drawTopLineHook(ctx, {
          text: params.topLine,
          framingMode: params.framingMode,
          canvasWidth: OUTPUT_WIDTH,
          canvasHeight: OUTPUT_HEIGHT,
        });
      }

      if (watermarkImg) {
        drawWatermarkOverlay(ctx, watermarkImg, params.watermark.position, params.watermark.opacity);
      }

      const timestamp = frameIdx * frameDurationUs;
      const frame = new VideoFrame(canvas, {
        timestamp,
        duration: frameDurationUs,
      });

      while (videoEncoder.encodeQueueSize > 8) {
        await new Promise((r) => setTimeout(r, 8));
      }

      videoEncoder.encode(frame, { keyFrame: frameIdx % (OUTPUT_FPS * 2) === 0 });
      frame.close();

      if (frameIdx % 10 === 0 || frameIdx === totalFrames - 1) {
        params.onProgress?.((frameIdx + 1) / totalFrames);
      }
    };

    if (canStreamVideo && videoTrack) {
      // Fast hardware-accelerated sequential WebCodecs decoding via mediabunny CanvasSink
      const timestamps = Array.from(
        { length: totalFrames },
        (_, idx) => params.clipStart + idx / OUTPUT_FPS,
      );
      const sink = new CanvasSink(videoTrack, { poolSize: 2 });
      let frameIdx = 0;
      let lastCanvas: HTMLCanvasElement | OffscreenCanvas | null = null;
      let lastW = trajectory.sourceWidth;
      let lastH = trajectory.sourceHeight;

      for await (const wrapped of sink.canvasesAtTimestamps(timestamps)) {
        if (wrapped?.canvas) {
          lastCanvas = wrapped.canvas;
          lastW = wrapped.canvas.width;
          lastH = wrapped.canvas.height;
        }
        if (lastCanvas) {
          await encodeCompositedFrame(frameIdx, lastCanvas, lastW, lastH);
        }
        frameIdx += 1;
      }
    } else {
      // Fallback: HTMLVideoElement frame stepping
      if (!fallbackVideoHandle) {
        fallbackVideoHandle = await loadVideoElement(params.sourceBlob);
      }
      const video = fallbackVideoHandle.video;
      for (let frameIdx = 0; frameIdx < totalFrames; frameIdx++) {
        await seekExact(video, params.clipStart + frameIdx / OUTPUT_FPS);
        await encodeCompositedFrame(
          frameIdx,
          video,
          video.videoWidth || 1280,
          video.videoHeight || 720,
        );
      }
    }

    if (audioEncoder && audioSetup && clipAudioBuffer) {
      encodeResampledAudioBuffer(
        clipAudioBuffer,
        audioSetup.sampleRate,
        audioSetup.channels,
        audioEncoder,
      );
      await audioEncoder.flush();
      audioEncoder.close();
    }

    await videoEncoder.flush();
    videoEncoder.close();
    if (encoderError) throw encoderError;

    muxer.finalize();
    const blob = new Blob([target.buffer], { type: "video/mp4" });
    return {
      blob,
      appliedTrackingMode: trajectory.appliedMode,
      trackingFallbackReason: trajectory.fallbackReason,
    };
  } finally {
    fallbackVideoHandle?.cleanup();
    input.dispose();
  }
}
