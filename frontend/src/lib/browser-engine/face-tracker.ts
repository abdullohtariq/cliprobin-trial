import type { CropPreviewResponse, TrackingMode } from "@/src/lib/api";
import { withBasePath } from "@/src/lib/runtime";

export interface CropTrajectory {
  sourceWidth: number;
  sourceHeight: number;
  cropWidth: number;
  cropHeight: number;
  alreadyVertical: boolean;
  requestedMode: TrackingMode;
  appliedMode: string;
  fallbackReason: string | null;
  cropAnchorX: number;
  defaultX: number;
  keyframes: Array<[number, number]>; // [clipRelativeTimeSeconds, cropX]
}

const TARGET_ASPECT = 9 / 16;

export function computeCropGeometry(sourceWidth: number, sourceHeight: number) {
  const safeW = Math.max(16, Math.round(sourceWidth));
  const safeH = Math.max(16, Math.round(sourceHeight));
  const srcAspect = safeW / safeH;
  const alreadyVertical = srcAspect <= TARGET_ASPECT + 0.03;

  if (alreadyVertical) {
    return {
      sourceWidth: safeW,
      sourceHeight: safeH,
      cropWidth: safeW,
      cropHeight: safeH,
      alreadyVertical: true,
    };
  }

  const cropHeight = safeH;
  const cropWidth = Math.min(safeW, Math.max(16, Math.round(safeH * TARGET_ASPECT)));
  return {
    sourceWidth: safeW,
    sourceHeight: safeH,
    cropWidth,
    cropHeight,
    alreadyVertical: false,
  };
}

export function anchorToCropX(sourceWidth: number, cropWidth: number, cropAnchorX: number): number {
  const clampedAnchor = Math.max(0, Math.min(1, Number.isFinite(cropAnchorX) ? cropAnchorX : 0.5));
  const maxX = Math.max(0, sourceWidth - cropWidth);
  return Math.round(maxX * clampedAnchor);
}

export function sampleCropXAt(trajectory: CropTrajectory, relTime: number): number {
  const kf = trajectory.keyframes;
  if (!kf.length) return trajectory.defaultX;
  if (relTime <= kf[0][0]) return kf[0][1];
  if (relTime >= kf[kf.length - 1][0]) return kf[kf.length - 1][1];

  for (let i = 0; i < kf.length - 1; i++) {
    const [t0, x0] = kf[i];
    const [t1, x1] = kf[i + 1];
    if (relTime >= t0 && relTime <= t1) {
      if (trajectory.appliedMode === "cuts") {
        return x0;
      }
      const span = Math.max(0.0001, t1 - t0);
      const alpha = (relTime - t0) / span;
      return Math.round(x0 + (x1 - x0) * alpha);
    }
  }
  return trajectory.defaultX;
}

type FaceCenterDetector = (canvas: HTMLCanvasElement) => Promise<number | null>;

let cachedFaceDetector: Promise<FaceCenterDetector | null> | null = null;

/**
 * Uses the native browser FaceDetector API when available, otherwise lazily runs
 * the bundled YuNet ONNX model via onnxruntime-web. Always degrades cleanly to null.
 */
async function getFaceCenterDetector(): Promise<FaceCenterDetector | null> {
  if (cachedFaceDetector) return cachedFaceDetector;
  cachedFaceDetector = (async (): Promise<FaceCenterDetector | null> => {
    // 1. Check native browser FaceDetector (zero overhead on supported Chromium builds)
    const GlobalFaceDetector = (window as unknown as {
      FaceDetector?: new (opts?: { fastMode?: boolean; maxDetectedFaces?: number }) => {
        detect: (image: HTMLCanvasElement) => Promise<Array<{ boundingBox: DOMRectReadOnly }>>;
      };
    }).FaceDetector;
    if (typeof GlobalFaceDetector === "function") {
      try {
        const detector = new GlobalFaceDetector({ fastMode: true, maxDetectedFaces: 3 });
        return async (canvas) => {
          const faces = await detector.detect(canvas);
          if (!faces.length) return null;
          let best = faces[0];
          let bestArea = 0;
          for (const face of faces) {
            const area = face.boundingBox.width * face.boundingBox.height;
            if (area > bestArea) {
              bestArea = area;
              best = face;
            }
          }
          return (best.boundingBox.x + best.boundingBox.width / 2) / canvas.width;
        };
      } catch {
        // Fall through to YuNet ONNX
      }
    }

    // 2. Bundled YuNet ONNX via onnxruntime-web
    try {
      const ort = await import("onnxruntime-web");
      const INPUT_SIZE = 320;
      const session = await ort.InferenceSession.create(withBasePath("/models/face_detection_yunet_2023mar.onnx"), {
        executionProviders: ["wasm"],
      });
      const inputName = session.inputNames[0];
      const offscreen = document.createElement("canvas");
      offscreen.width = INPUT_SIZE;
      offscreen.height = INPUT_SIZE;
      const offCtx = offscreen.getContext("2d", { willReadFrequently: true });
      if (!offCtx) return null;

      return async (canvas) => {
        offCtx.drawImage(canvas, 0, 0, INPUT_SIZE, INPUT_SIZE);
        const { data } = offCtx.getImageData(0, 0, INPUT_SIZE, INPUT_SIZE);
        const floatData = new Float32Array(3 * INPUT_SIZE * INPUT_SIZE);
        const plane = INPUT_SIZE * INPUT_SIZE;
        // YuNet expects BGR NCHW float32 in [0, 255]
        for (let i = 0; i < plane; i++) {
          floatData[i] = data[i * 4 + 2]; // B
          floatData[plane + i] = data[i * 4 + 1]; // G
          floatData[plane * 2 + i] = data[i * 4]; // R
        }
        const tensor = new ort.Tensor("float32", floatData, [1, 3, INPUT_SIZE, INPUT_SIZE]);
        const outputs = await session.run({ [inputName]: tensor });

        const strides = [8, 16, 32] as const;
        let bestScore = 0.55;
        let bestCenterX: number | null = null;

        for (const stride of strides) {
          const cls = outputs[`cls_${stride}`]?.data as Float32Array | undefined;
          const obj = outputs[`obj_${stride}`]?.data as Float32Array | undefined;
          const bbox = outputs[`bbox_${stride}`]?.data as Float32Array | undefined;
          if (!cls || !obj || !bbox) continue;

          const cols = Math.floor(INPUT_SIZE / stride);
          for (let idx = 0; idx < cls.length; idx++) {
            const c = Math.max(0, Math.min(1, cls[idx]));
            const o = Math.max(0, Math.min(1, obj[idx]));
            const score = Math.sqrt(c * o);
            if (score <= bestScore) continue;
            const col = idx % cols;
            const cx = (col + bbox[idx * 4]) * stride;
            bestScore = score;
            bestCenterX = Math.max(0, Math.min(1, cx / INPUT_SIZE));
          }
        }
        return bestCenterX;
      };
    } catch {
      return null;
    }
  })();
  return cachedFaceDetector;
}

async function seekVideo(video: HTMLVideoElement, timeSec: number): Promise<void> {
  return new Promise((resolve) => {
    const clamped = Math.max(0, Math.min(video.duration || timeSec, timeSec));
    if (Math.abs(video.currentTime - clamped) < 0.01) {
      resolve();
      return;
    }
    const onSeeked = () => {
      video.removeEventListener("seeked", onSeeked);
      resolve();
    };
    video.addEventListener("seeked", onSeeked, { once: true });
    video.currentTime = clamped;
  });
}

export async function computeBrowserCropTrajectory(params: {
  video: HTMLVideoElement;
  clipStart: number;
  clipEnd: number;
  trackingMode: TrackingMode;
  cropAnchorX: number;
  signal?: AbortSignal;
}): Promise<CropTrajectory> {
  const geom = computeCropGeometry(params.video.videoWidth || 1280, params.video.videoHeight || 720);
  const defaultX = anchorToCropX(geom.sourceWidth, geom.cropWidth, params.cropAnchorX);

  if (geom.alreadyVertical || params.trackingMode === "locked") {
    return {
      ...geom,
      requestedMode: params.trackingMode,
      appliedMode: "locked",
      fallbackReason: null,
      cropAnchorX: params.cropAnchorX,
      defaultX,
      keyframes: [[0, defaultX]],
    };
  }

  const detector = await getFaceCenterDetector();
  if (!detector) {
    return {
      ...geom,
      requestedMode: params.trackingMode,
      appliedMode: "locked",
      fallbackReason: "Browser face tracking unavailable — used Locked Crop instead.",
      cropAnchorX: params.cropAnchorX,
      defaultX,
      keyframes: [[0, defaultX]],
    };
  }

  const duration = Math.max(0.5, params.clipEnd - params.clipStart);
  const sampleStep = Math.max(0.5, duration / 18); // ~18 samples per clip keeps browser scanning snappy
  const sampleCanvas = document.createElement("canvas");
  sampleCanvas.width = 320;
  sampleCanvas.height = Math.max(180, Math.round((320 * geom.sourceHeight) / geom.sourceWidth));
  const sampleCtx = sampleCanvas.getContext("2d");

  if (!sampleCtx) {
    return {
      ...geom,
      requestedMode: params.trackingMode,
      appliedMode: "locked",
      fallbackReason: "Could not initialize canvas for face tracking.",
      cropAnchorX: params.cropAnchorX,
      defaultX,
      keyframes: [[0, defaultX]],
    };
  }

  const rawPoints: Array<[number, number]> = [];
  const maxX = Math.max(0, geom.sourceWidth - geom.cropWidth);

  for (let rel = 0; rel <= duration; rel += sampleStep) {
    if (params.signal?.aborted) {
      throw new DOMException("Face tracking cancelled", "AbortError");
    }
    await seekVideo(params.video, params.clipStart + rel);
    sampleCtx.drawImage(params.video, 0, 0, sampleCanvas.width, sampleCanvas.height);
    const centerRatio = await detector(sampleCanvas).catch(() => null);
    if (centerRatio !== null) {
      const targetX = Math.max(
        0,
        Math.min(maxX, Math.round(centerRatio * geom.sourceWidth - geom.cropWidth / 2)),
      );
      rawPoints.push([Number(rel.toFixed(2)), targetX]);
    }
  }

  if (rawPoints.length === 0) {
    return {
      ...geom,
      requestedMode: params.trackingMode,
      appliedMode: "locked",
      fallbackReason: "No speaker face detected — used Locked Crop anchor.",
      cropAnchorX: params.cropAnchorX,
      defaultX,
      keyframes: [[0, defaultX]],
    };
  }

  // Exponential smoothing for Follow Speaker, or hold-with-hysteresis for Speaker Cuts
  const smoothed: Array<[number, number]> = [];
  let prevX = rawPoints[0][1];
  const cutThreshold = Math.round(geom.cropWidth * 0.22);

  for (const [t, x] of rawPoints) {
    if (params.trackingMode === "cuts") {
      if (Math.abs(x - prevX) >= cutThreshold || smoothed.length === 0) {
        prevX = x;
        smoothed.push([t, prevX]);
      }
    } else {
      prevX = Math.round(prevX * 0.62 + x * 0.38);
      smoothed.push([t, prevX]);
    }
  }

  return {
    ...geom,
    requestedMode: params.trackingMode,
    appliedMode: params.trackingMode,
    fallbackReason: null,
    cropAnchorX: params.cropAnchorX,
    defaultX: smoothed[0][1],
    keyframes: smoothed,
  };
}

export function trajectoryToCropPreview(trajectory: CropTrajectory, clipDuration: number): CropPreviewResponse {
  const x = trajectory.defaultX;
  return {
    source_width: trajectory.sourceWidth,
    source_height: trajectory.sourceHeight,
    crop_width: trajectory.cropWidth,
    crop_height: trajectory.cropHeight,
    already_vertical: trajectory.alreadyVertical,
    requested_tracking_mode: trajectory.requestedMode,
    applied_tracking_mode: trajectory.appliedMode,
    fallback_reason: trajectory.fallbackReason,
    crop_anchor_x: trajectory.cropAnchorX,
    x,
    x_ratio: trajectory.sourceWidth > 0 ? x / trajectory.sourceWidth : 0,
    w_ratio: trajectory.sourceWidth > 0 ? trajectory.cropWidth / trajectory.sourceWidth : 1,
    segments: [
      {
        start: 0,
        end: clipDuration,
        x,
        keyframes: trajectory.keyframes,
      },
    ],
  };
}
