import { zipSync } from "fflate";
import type {
  ActiveJob,
  AIDeveloperStatus,
  CaptionAnimation,
  CaptionStyle,
  CaptionStyleInfo,
  Clip,
  ClipGenerationJob,
  CropPreviewResponse,
  FramingMode,
  LocalTranscriptionJob,
  Project,
  ProjectGenerationOptions,
  TrackingMode,
  WatermarkPosition,
  WatermarkStatus,
  YouTubeStatusResponse,
} from "@/src/lib/api";
import { analyzeTranscriptInBrowser } from "./analyzer";
import { listBrowserCaptionStyles } from "./caption-styles-spec";
import { computeBrowserCropTrajectory, trajectoryToCropPreview } from "./face-tracker";
import { enforcePlanPerks, getActivePlanSnapshot } from "./perks";
import {
  createBrowserProject,
  deleteBrowserProject,
  deleteBrowserWatermarkBlob,
  getBrowserAIDeveloperConfig,
  getBrowserAnalysis,
  getBrowserClipBlob,
  getBrowserClipObjectUrl,
  getBrowserProject,
  getBrowserSourceBlob,
  getBrowserTranscript,
  getBrowserWatermarkBlob,
  getBrowserWatermarkObjectUrl,
  getBrowserWatermarkSettings,
  listBrowserClipBlobs,
  listBrowserProjects,
  replaceProjectClipBlobs,
  saveBrowserAIDeveloperConfig,
  saveBrowserAnalysis,
  saveBrowserClipBlob,
  saveBrowserProject,
  saveBrowserTranscript,
  saveBrowserWatermarkBlob,
  saveBrowserWatermarkSettings,
  updateBrowserProjectTitle,
} from "./storage";
import { probeBrowserVideoDuration, transcribeVideoInBrowser } from "./transcriber";
import {
  decodeSourceAudioForRendering,
  isWebCodecsSupported,
  renderClipInBrowser,
  type WatermarkRenderConfig,
} from "./video-renderer";
import { withBasePath } from "@/src/lib/runtime";

const ALLOWED_WATERMARK_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);
const MAX_WATERMARK_BYTES = 10 * 1024 * 1024;

const transcriptionJobs = new Map<string, LocalTranscriptionJob>();
const transcriptionAborts = new Map<string, AbortController>();
const generationJobs = new Map<string, ClipGenerationJob>();
const generationAborts = new Map<string, AbortController>();
const latestJobByProject = new Map<string, string>();

function dispatchWindowEvent(name: string, detail?: unknown): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(name, { detail }));
  }
}

export async function browserCheckEngineHealth(): Promise<boolean> {
  return (
    typeof window !== "undefined" &&
    typeof indexedDB !== "undefined" &&
    typeof Worker !== "undefined" &&
    isWebCodecsSupported()
  );
}

export async function browserGetCaptionStyles(): Promise<CaptionStyleInfo[]> {
  return listBrowserCaptionStyles();
}

export async function browserGetActiveJobs(): Promise<ActiveJob[]> {
  const active: ActiveJob[] = [];
  for (const job of transcriptionJobs.values()) {
    if (job.status === "queued" || job.status === "processing") {
      active.push({
        id: `trans_${job.project_id}`,
        kind: "transcription",
        project_id: job.project_id,
        status: job.status,
        step: job.step,
        progress: job.progress,
      });
    }
  }
  for (const job of generationJobs.values()) {
    if (job.status === "queued" || job.status === "processing" || job.status === "cancelling") {
      active.push({
        id: job.job_id,
        kind: "generation",
        project_id: job.project_id,
        status: job.status,
        step: job.step,
        progress: job.progress,
        completed_clips: job.completed_clips,
        total_clips: job.total_clips,
        ready_clips: job.ready_clips,
      });
    }
  }
  return active;
}

export async function browserTranscribeLocalVideo(
  video: File,
  onUploadProgress: (progress: number) => void,
  signal?: AbortSignal,
): Promise<LocalTranscriptionJob> {
  if (signal?.aborted) {
    throw new DOMException("Video upload was cancelled", "AbortError");
  }
  onUploadProgress(25);
  const duration = await probeBrowserVideoDuration(video);
  onUploadProgress(65);
  const project = await createBrowserProject({
    sourceBlob: video,
    sourceName: video.name,
    sourceDuration: duration,
  });
  onUploadProgress(100);

  const initialJob: LocalTranscriptionJob = {
    project_id: project.project_id,
    status: "processing",
    step: "Preparing local browser transcription…",
    progress: 5,
  };
  transcriptionJobs.set(project.project_id, initialJob);
  dispatchWindowEvent("cliprobin:job-started");

  const controller = new AbortController();
  transcriptionAborts.set(project.project_id, controller);
  if (signal) {
    signal.addEventListener("abort", () => controller.abort(), { once: true });
  }

  void (async () => {
    try {
      const transcript = await transcribeVideoInBrowser({
        sourceBlob: video,
        durationSeconds: duration,
        signal: controller.signal,
        onProgress: (progress, step) => {
          transcriptionJobs.set(project.project_id, {
            project_id: project.project_id,
            status: "processing",
            step,
            progress,
          });
        },
      });
      await saveBrowserTranscript(project.project_id, transcript);
      transcriptionJobs.set(project.project_id, {
        project_id: project.project_id,
        status: "completed",
        step: transcript.has_audio ? "Transcription complete" : "Silent video ready",
        progress: 100,
        result: {
          project_id: project.project_id,
          status: "completed",
          text_file: "transcript.txt",
          json_file: "transcript.json",
          segments: transcript.segments.length,
        },
      });
    } catch (err) {
      const cancelled =
        controller.signal.aborted ||
        (err instanceof DOMException && err.name === "AbortError");
      transcriptionJobs.set(project.project_id, {
        project_id: project.project_id,
        status: cancelled ? "cancelled" : "failed",
        step: cancelled ? "Cancelled" : "Transcription failed",
        progress: 0,
        error: cancelled
          ? undefined
          : err instanceof Error
            ? err.message
            : "Browser speech transcription failed",
      });
    } finally {
      transcriptionAborts.delete(project.project_id);
    }
  })();

  return initialJob;
}

export async function browserTranscribeVideo(
  projectId: string,
  signal?: AbortSignal,
): Promise<LocalTranscriptionJob> {
  const project = await getBrowserProject(projectId);
  const sourceBlob = await getBrowserSourceBlob(projectId);
  if (!project || !sourceBlob) {
    throw new Error("Project source video not found in browser storage.");
  }

  const initialJob: LocalTranscriptionJob = {
    project_id: projectId,
    status: "processing",
    step: "Starting local browser transcription…",
    progress: 5,
  };
  transcriptionJobs.set(projectId, initialJob);
  dispatchWindowEvent("cliprobin:job-started");

  const controller = new AbortController();
  transcriptionAborts.set(projectId, controller);
  if (signal) {
    signal.addEventListener("abort", () => controller.abort(), { once: true });
  }

  void (async () => {
    try {
      const transcript = await transcribeVideoInBrowser({
        sourceBlob,
        durationSeconds: project.source_duration,
        signal: controller.signal,
        onProgress: (progress, step) => {
          transcriptionJobs.set(projectId, {
            project_id: projectId,
            status: "processing",
            step,
            progress,
          });
        },
      });
      await saveBrowserTranscript(projectId, transcript);
      transcriptionJobs.set(projectId, {
        project_id: projectId,
        status: "completed",
        step: "Transcription complete",
        progress: 100,
        result: {
          project_id: projectId,
          status: "completed",
          text_file: "transcript.txt",
          json_file: "transcript.json",
          segments: transcript.segments.length,
        },
      });
    } catch (err) {
      const cancelled =
        controller.signal.aborted ||
        (err instanceof DOMException && err.name === "AbortError");
      transcriptionJobs.set(projectId, {
        project_id: projectId,
        status: cancelled ? "cancelled" : "failed",
        step: cancelled ? "Cancelled" : "Transcription failed",
        progress: 0,
        error: cancelled
          ? undefined
          : err instanceof Error
            ? err.message
            : "Browser speech transcription failed",
      });
    } finally {
      transcriptionAborts.delete(projectId);
    }
  })();

  return initialJob;
}

export async function browserGetLocalTranscriptionJob(
  projectId: string,
): Promise<LocalTranscriptionJob> {
  const existing = transcriptionJobs.get(projectId);
  if (existing) return existing;
  const transcript = await getBrowserTranscript(projectId);
  if (transcript) {
    return {
      project_id: projectId,
      status: "completed",
      step: "Complete",
      progress: 100,
      result: {
        project_id: projectId,
        status: "completed",
        text_file: "transcript.txt",
        json_file: "transcript.json",
        segments: transcript.segments.length,
      },
    };
  }
  throw new Error("Transcription job not found");
}

async function resolveWatermarkConfig(
  showWatermark: boolean,
  allowCustomWatermark: boolean,
): Promise<WatermarkRenderConfig> {
  if (!showWatermark) {
    return { enabled: false, imageUrl: null, position: "top_right", opacity: 100 };
  }
  const settings = await getBrowserWatermarkSettings();
  if (allowCustomWatermark) {
    const customUrl = await getBrowserWatermarkObjectUrl();
    if (customUrl) {
      return {
        enabled: true,
        imageUrl: customUrl,
        position: settings.position,
        opacity: settings.opacity,
      };
    }
  }
  return {
    enabled: true,
    imageUrl: withBasePath("/watermark.png"),
    position: allowCustomWatermark ? settings.position : "top_right",
    opacity: allowCustomWatermark ? settings.opacity : 85,
  };
}

export async function browserGenerateClips(
  projectId: string,
  showSubtitles = true,
  onProgress?: (job: ClipGenerationJob) => void,
  clipDurationSeconds: 12 | 15 | 30 | 60 | 90 = 30,
  showWatermark = true,
  framingMode: FramingMode = "standard",
  captionStyle: CaptionStyle = "classic",
  captionAnimation?: CaptionAnimation,
  clipCount?: number,
  generationMode: "random" | "ai" = "random",
  faceTracking?: boolean,
  options?: {
    signal?: AbortSignal;
    onJobCreated?: (jobId: string) => void;
    trackingMode?: TrackingMode;
    cropAnchorX?: number;
    hostedHookAccountId?: string;
  },
): Promise<{ clips: Clip[]; cancelled: boolean }> {
  const project = await getBrowserProject(projectId);
  const sourceBlob = await getBrowserSourceBlob(projectId);
  if (!project || !sourceBlob) {
    throw new Error("Project source video not found in browser storage.");
  }

  // Enforce Free vs Pro perks inside the engine using the live Supabase plan snapshot
  const snapshot = getActivePlanSnapshot();
  const aiDev = getBrowserAIDeveloperConfig();
  const hasByokKey = aiDev.developer_mode && Boolean(aiDev.api_key);
  const availableCredits =
    snapshot.plan?.hookCredits?.availableNow ?? snapshot.plan?.hookCredits?.remaining ?? 0;
  const hasHostedCredits = Boolean(
    snapshot.isPro && (options?.hostedHookAccountId || snapshot.accountId) && availableCredits > 0,
  );

  const enforced = enforcePlanPerks({
    isPro: snapshot.isPro,
    captionStyle,
    showWatermark,
    generationMode,
    hasByokKey,
    hasHostedCredits,
  });

  const effectiveStyle = enforced.captionStyle as CaptionStyle;
  const effectiveShowWatermark = enforced.showWatermark;
  const effectiveMode = enforced.generationMode;
  const effectiveTrackingMode: TrackingMode =
    framingMode === "true_9_16"
      ? options?.trackingMode ?? (faceTracking ? "follow" : "locked")
      : "locked";
  const effectiveAnchor = options?.cropAnchorX ?? 0.5;
  const effectiveAnim: CaptionAnimation | null =
    effectiveStyle === "classic" ? "pop" : captionAnimation ?? null;

  const jobId = `job_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  latestJobByProject.set(projectId, jobId);
  options?.onJobCreated?.(jobId);

  const controller = new AbortController();
  generationAborts.set(jobId, controller);
  if (options?.signal) {
    if (options.signal.aborted) {
      controller.abort();
    } else {
      options.signal.addEventListener("abort", () => controller.abort(), { once: true });
    }
  }

  const updateJob = (patch: Partial<ClipGenerationJob>) => {
    const prev = generationJobs.get(jobId) ?? {
      job_id: jobId,
      project_id: projectId,
      status: "queued" as const,
      step: "Preparing clip analysis",
      progress: 0,
      completed_clips: 0,
      total_clips: 0,
    };
    const next = { ...prev, ...patch };
    generationJobs.set(jobId, next);
    onProgress?.(next);
  };

  dispatchWindowEvent("cliprobin:job-started");
  updateJob({
    status: "processing",
    step: effectiveMode === "ai" ? "Finding viral hooks with Gemini…" : "Analyzing transcript locally…",
    progress: 6,
    requested_generation_mode: generationMode,
    applied_generation_mode: effectiveMode,
    tracking_mode: effectiveTrackingMode,
    requested_tracking_mode: effectiveTrackingMode,
    crop_anchor_x: effectiveAnchor,
  });

  try {
    const transcript = (await getBrowserTranscript(projectId)) ?? {
      segments: [],
      text: "",
      language: "en",
      duration: project.source_duration,
      covered_duration: project.source_duration,
      is_complete: true,
      has_audio: false,
    };

    const existingAnalysis = await getBrowserAnalysis(projectId);
    const existingTopLines = new Map<string, string>();
    for (const c of project.clips || []) {
      if (c.top_line) existingTopLines.set(c.id, c.top_line);
    }

    const durationSeconds =
      project.source_duration > 0
        ? project.source_duration
        : transcript.duration > 0
          ? transcript.duration
          : await probeBrowserVideoDuration(sourceBlob);

    const requestedClipCount =
      typeof clipCount === "number" && clipCount > 0
        ? clipCount
        : Math.max(1, Math.min(5, Math.floor(durationSeconds / clipDurationSeconds) || 1));

    // Reuse cached AI hooks if only captions/framing/watermark changed (saving Gemini credits!)
    const canReuseAnalysis =
      existingAnalysis &&
      existingAnalysis.clips.length > 0 &&
      existingAnalysis.applied_generation_mode === effectiveMode &&
      project.generation_options?.clip_duration_seconds === clipDurationSeconds &&
      (project.generation_options?.clip_count ?? existingAnalysis.clips.length) === requestedClipCount;

    let analyzedClips = canReuseAnalysis ? existingAnalysis.clips : [];
    let appliedMode = canReuseAnalysis
      ? (existingAnalysis.applied_generation_mode ?? effectiveMode)
      : effectiveMode;
    let aiProvider = canReuseAnalysis ? (existingAnalysis.ai_provider ?? null) : null;
    let aiModel = canReuseAnalysis ? (existingAnalysis.ai_model ?? null) : null;
    let aiFallbackReason = canReuseAnalysis ? (existingAnalysis.ai_fallback_reason ?? null) : null;

    if (!canReuseAnalysis) {
      const analysis = await analyzeTranscriptInBrowser({
        segments: transcript.segments,
        durationSeconds,
        clipDurationSeconds,
        clipCount: requestedClipCount,
        generationMode: effectiveMode,
        hostedHookAccountId: options?.hostedHookAccountId || snapshot.accountId || undefined,
        signal: controller.signal,
      });
      analyzedClips = analysis.clips;
      appliedMode = analysis.applied_generation_mode;
      aiProvider = analysis.ai_provider;
      aiModel = analysis.ai_model;
      aiFallbackReason = analysis.ai_fallback_reason;

      // Only cache successful analyses (never cache a failed AI fallback as AI)
      if (generationMode !== "ai" || appliedMode === "ai") {
        await saveBrowserAnalysis(projectId, {
          project_id: projectId,
          analyzer_version: 2,
          clips: analyzedClips,
          generation_mode: appliedMode,
          requested_generation_mode: generationMode,
          applied_generation_mode: appliedMode,
          ai_provider: aiProvider,
          ai_model: aiModel,
          ai_fallback_reason: aiFallbackReason,
        });
      }
    }

    if (controller.signal.aborted) {
      updateJob({ status: "cancelled", step: "Cancelled" });
      return { clips: [], cancelled: true };
    }

    updateJob({
      step: "Preparing local audio & browser encoder…",
      progress: 14,
      total_clips: analyzedClips.length,
      completed_clips: 0,
      applied_generation_mode: appliedMode,
      ai_provider: aiProvider,
      ai_model: aiModel,
      ai_fallback_reason: aiFallbackReason,
    });

    const decodedAudio = transcript.has_audio
      ? await decodeSourceAudioForRendering(sourceBlob)
      : null;
    const watermarkConfig = await resolveWatermarkConfig(
      effectiveShowWatermark,
      enforced.allowCustomWatermark,
    );

    const stagedBlobs: Array<{ filename: string; blob: Blob }> = [];
    const readyClips: Clip[] = [];
    let lastAppliedTracking: string = effectiveTrackingMode;
    let lastTrackingFallback: string | null = null;

    for (let i = 0; i < analyzedClips.length; i++) {
      if (controller.signal.aborted) {
        updateJob({ status: "cancelled", step: "Cancelled" });
        return { clips: [], cancelled: true };
      }

      const spec = analyzedClips[i];
      const clipId = spec.id || `clip_${String(i + 1).padStart(3, "0")}`;
      const filename = `${clipId}.mp4`;
      const topLine = existingTopLines.get(clipId) ?? spec.top_line;

      updateJob({
        step: `Rendering clip ${i + 1} of ${analyzedClips.length} in browser…`,
        progress: Math.round(15 + (i / Math.max(1, analyzedClips.length)) * 80),
        completed_clips: i,
        total_clips: analyzedClips.length,
        ready_clips: [...readyClips],
      });

      const rendered = await renderClipInBrowser({
        sourceBlob,
        clipStart: spec.start,
        clipEnd: spec.end,
        framingMode,
        trackingMode: effectiveTrackingMode,
        cropAnchorX: effectiveAnchor,
        showSubtitles,
        captionStyle: effectiveStyle,
        captionAnimation: effectiveAnim,
        transcriptSegments: transcript.segments,
        topLine,
        watermark: watermarkConfig,
        decodedAudioBuffer: decodedAudio,
        signal: controller.signal,
        onProgress: (clipFrac) => {
          const overall = 15 + ((i + clipFrac) / Math.max(1, analyzedClips.length)) * 80;
          updateJob({
            step: `Rendering clip ${i + 1} of ${analyzedClips.length} (${Math.round(clipFrac * 100)}%)…`,
            progress: Math.round(overall),
            completed_clips: i,
            total_clips: analyzedClips.length,
            ready_clips: [...readyClips],
          });
        },
      });

      lastAppliedTracking = rendered.appliedTrackingMode;
      lastTrackingFallback = rendered.trackingFallbackReason;
      stagedBlobs.push({ filename, blob: rendered.blob });

      readyClips.push({
        id: clipId,
        title: spec.title,
        start: spec.start,
        end: spec.end,
        duration: Number((spec.end - spec.start).toFixed(2)),
        score: spec.score,
        reason: spec.reason,
        file: filename,
        top_line: topLine,
        framing_mode: framingMode,
        caption_style: effectiveStyle,
        caption_animation: effectiveAnim ?? undefined,
        face_tracking: effectiveTrackingMode === "follow",
        tracking_mode: effectiveTrackingMode,
        crop_anchor_x: effectiveAnchor,
        selection_method: spec.selection_method,
        requested_generation_mode: generationMode,
        applied_generation_mode: appliedMode,
        status: "ready",
      });
    }

    if (controller.signal.aborted) {
      updateJob({ status: "cancelled", step: "Cancelled" });
      return { clips: [], cancelled: true };
    }

    // Atomic commit of all rendered clips to IndexedDB
    const versionMap = await replaceProjectClipBlobs(projectId, stagedBlobs);
    const committedClips: Clip[] = readyClips.map((c) => ({
      ...c,
      v: versionMap.get(c.file) ?? `${Date.now()}`,
    }));

    const genOptions: ProjectGenerationOptions = {
      generation_mode: appliedMode,
      requested_generation_mode: generationMode,
      applied_generation_mode: appliedMode,
      ai_provider: aiProvider,
      ai_model: aiModel,
      ai_fallback_reason: aiFallbackReason,
      show_subtitles: showSubtitles,
      show_watermark: effectiveShowWatermark,
      framing_mode: framingMode,
      caption_style: effectiveStyle,
      caption_animation: effectiveAnim,
      face_tracking: effectiveTrackingMode === "follow",
      tracking_mode: effectiveTrackingMode,
      requested_tracking_mode: effectiveTrackingMode,
      applied_tracking_mode: lastAppliedTracking,
      tracking_fallback_reason: lastTrackingFallback,
      crop_anchor_x: effectiveAnchor,
      clip_duration_seconds: clipDurationSeconds,
      clip_count: requestedClipCount,
    };

    project.clips = committedClips;
    project.source_duration = durationSeconds;
    project.generation_options = genOptions;
    await saveBrowserProject(project);

    updateJob({
      status: "completed",
      step: "Complete",
      progress: 100,
      completed_clips: committedClips.length,
      total_clips: committedClips.length,
      clips: committedClips,
      ready_clips: committedClips,
      applied_tracking_mode: lastAppliedTracking,
      tracking_fallback_reason: lastTrackingFallback,
    });

    return { clips: committedClips, cancelled: false };
  } catch (err) {
    const cancelled =
      controller.signal.aborted ||
      (err instanceof DOMException && err.name === "AbortError");
    if (cancelled) {
      updateJob({ status: "cancelled", step: "Cancelled", error: undefined });
      return { clips: [], cancelled: true };
    }
    const msg = err instanceof Error ? err.message : "Clip generation failed";
    updateJob({ status: "failed", step: "Failed", error: msg });
    throw err;
  } finally {
    generationAborts.delete(jobId);
  }
}

export async function browserCancelClipGeneration(
  projectId: string,
  jobId: string,
): Promise<ClipGenerationJob> {
  const controller = generationAborts.get(jobId);
  if (controller) {
    controller.abort();
  }
  const existing = generationJobs.get(jobId);
  const cancelled: ClipGenerationJob = existing
    ? { ...existing, status: "cancelled", step: "Cancelled" }
    : {
        job_id: jobId,
        project_id: projectId,
        status: "cancelled",
        step: "Cancelled",
        progress: 0,
        completed_clips: 0,
        total_clips: 0,
      };
  generationJobs.set(jobId, cancelled);
  return cancelled;
}

export async function browserGetLatestClipGenerationJob(
  projectId: string,
): Promise<ClipGenerationJob | null> {
  const latestId = latestJobByProject.get(projectId);
  if (!latestId) return null;
  return generationJobs.get(latestId) ?? null;
}

export async function browserGetClips(projectId: string): Promise<{
  clips: Clip[];
  source_duration?: number;
  generation_options?: ProjectGenerationOptions;
}> {
  const project = await getBrowserProject(projectId);
  if (!project) {
    throw new Error("Project not found");
  }
  return {
    clips: project.clips || [],
    source_duration: project.source_duration,
    generation_options: project.generation_options,
  };
}

export async function browserGetProjects(): Promise<{ projects: Project[] }> {
  const projects = await listBrowserProjects();
  return { projects };
}

export async function browserDeleteProject(projectId: string): Promise<void> {
  transcriptionAborts.get(projectId)?.abort();
  const latestJobId = latestJobByProject.get(projectId);
  if (latestJobId) {
    generationAborts.get(latestJobId)?.abort();
  }
  await deleteBrowserProject(projectId);
}

export async function browserUpdateProjectTitle(
  projectId: string,
  title: string,
): Promise<{ project_id: string; title: string }> {
  const cleaned = await updateBrowserProjectTitle(projectId, title);
  return { project_id: projectId, title: cleaned };
}

export async function browserClipUrl(
  projectId: string,
  filename: string,
  version?: string,
): Promise<string> {
  return getBrowserClipObjectUrl(projectId, filename, version);
}

export async function browserGetProjectCropPreview(
  projectId: string,
  params: {
    start?: number;
    end?: number;
    trackingMode?: TrackingMode;
    cropAnchorX?: number;
  },
): Promise<CropPreviewResponse> {
  const sourceBlob = await getBrowserSourceBlob(projectId);
  if (!sourceBlob) {
    throw new Error("Project source video not found.");
  }
  const url = URL.createObjectURL(sourceBlob);
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.src = url;
  try {
    await new Promise<void>((resolve, reject) => {
      video.onloadeddata = () => resolve();
      video.onerror = () => reject(new Error("Could not inspect video dimensions."));
    });
    const start = Math.max(0, params.start ?? 0);
    const end = Math.max(start + 1, params.end ?? Math.min(video.duration || 10, start + 10));
    const trajectory = await computeBrowserCropTrajectory({
      video,
      clipStart: start,
      clipEnd: end,
      trackingMode: params.trackingMode ?? "locked",
      cropAnchorX: params.cropAnchorX ?? 0.5,
    });
    return trajectoryToCropPreview(trajectory, end - start);
  } finally {
    video.pause();
    video.removeAttribute("src");
    video.load();
    URL.revokeObjectURL(url);
  }
}

async function rerenderSingleBrowserClip(
  projectId: string,
  clipId: string,
  overrides: {
    top_line?: string | null;
    framing_mode?: FramingMode;
    face_tracking?: boolean;
    tracking_mode?: TrackingMode;
    crop_anchor_x?: number;
    show_watermark?: boolean;
    show_subtitles?: boolean;
    caption_style?: CaptionStyle;
    caption_animation?: CaptionAnimation;
  },
): Promise<{ clip: Clip }> {
  const project = await getBrowserProject(projectId);
  const sourceBlob = await getBrowserSourceBlob(projectId);
  if (!project || !sourceBlob) {
    throw new Error("Project source video not found.");
  }
  const cleanId = clipId.replace(/\.mp4$/, "");
  const clipIdx = project.clips.findIndex((c) => c.id === cleanId);
  if (clipIdx === -1) {
    throw new Error("Clip not found.");
  }

  const existing = project.clips[clipIdx];
  const opts = project.generation_options || {};
  const snapshot = getActivePlanSnapshot();

  const requestedStyle = overrides.caption_style ?? existing.caption_style ?? opts.caption_style ?? "classic";
  const requestedWatermark = overrides.show_watermark ?? opts.show_watermark ?? true;
  const enforced = enforcePlanPerks({
    isPro: snapshot.isPro,
    captionStyle: requestedStyle,
    showWatermark: requestedWatermark,
    generationMode: "random",
  });

  const framingMode = overrides.framing_mode ?? existing.framing_mode ?? opts.framing_mode ?? "standard";
  const trackingMode: TrackingMode =
    framingMode === "true_9_16"
      ? overrides.tracking_mode ??
        (overrides.face_tracking !== undefined
          ? overrides.face_tracking
            ? "follow"
            : "locked"
          : existing.tracking_mode ?? opts.tracking_mode ?? "locked")
      : "locked";
  const cropAnchorX = overrides.crop_anchor_x ?? existing.crop_anchor_x ?? opts.crop_anchor_x ?? 0.5;
  const showSubtitles = overrides.show_subtitles ?? opts.show_subtitles ?? true;
  const captionStyle = enforced.captionStyle as CaptionStyle;
  const captionAnimation =
    captionStyle === "classic"
      ? "pop"
      : overrides.caption_animation ?? existing.caption_animation ?? opts.caption_animation ?? null;
  const nextTopLine =
    overrides.top_line === null
      ? undefined
      : overrides.top_line !== undefined
        ? overrides.top_line.trim()
        : existing.top_line;

  const transcript = await getBrowserTranscript(projectId);
  const decodedAudio = transcript?.has_audio !== false
    ? await decodeSourceAudioForRendering(sourceBlob)
    : null;
  const watermark = await resolveWatermarkConfig(enforced.showWatermark, enforced.allowCustomWatermark);

  const rendered = await renderClipInBrowser({
    sourceBlob,
    clipStart: existing.start,
    clipEnd: existing.end,
    framingMode,
    trackingMode,
    cropAnchorX,
    showSubtitles,
    captionStyle,
    captionAnimation,
    transcriptSegments: transcript?.segments ?? [],
    topLine: nextTopLine,
    watermark,
    decodedAudioBuffer: decodedAudio,
  });

  const version = await saveBrowserClipBlob(projectId, existing.file, rendered.blob);
  const updatedClip: Clip = {
    ...existing,
    top_line: nextTopLine,
    framing_mode: framingMode,
    caption_style: captionStyle,
    caption_animation: captionAnimation ?? undefined,
    face_tracking: trackingMode === "follow",
    tracking_mode: trackingMode,
    crop_anchor_x: cropAnchorX,
    v: version,
  };

  project.clips[clipIdx] = updatedClip;
  await saveBrowserProject(project);
  return { clip: updatedClip };
}

export async function browserSetClipTopLine(
  projectId: string,
  clipId: string,
  topLine: string,
  options?: {
    show_watermark?: boolean;
    show_subtitles?: boolean;
    framing_mode?: FramingMode;
    caption_style?: CaptionStyle;
    caption_animation?: CaptionAnimation;
    face_tracking?: boolean;
    tracking_mode?: TrackingMode;
    crop_anchor_x?: number;
  },
): Promise<{ clip: Clip }> {
  const words = topLine.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) throw new Error("Top-line hook text cannot be empty.");
  if (words.length > 15) throw new Error("Top-line hook must be 15 words or fewer.");
  return rerenderSingleBrowserClip(projectId, clipId, { ...options, top_line: topLine.trim() });
}

export async function browserRemoveClipTopLine(
  projectId: string,
  clipId: string,
  options?: {
    show_watermark?: boolean;
    show_subtitles?: boolean;
    framing_mode?: FramingMode;
    caption_style?: CaptionStyle;
    caption_animation?: CaptionAnimation;
    face_tracking?: boolean;
    tracking_mode?: TrackingMode;
    crop_anchor_x?: number;
  },
): Promise<{ clip: Clip }> {
  return rerenderSingleBrowserClip(projectId, clipId, { ...options, top_line: null });
}

export async function browserReframeClip(
  projectId: string,
  clipId: string,
  options: {
    framing_mode?: FramingMode;
    face_tracking?: boolean;
    tracking_mode?: TrackingMode;
    crop_anchor_x?: number;
  },
): Promise<{ clip: Clip }> {
  return rerenderSingleBrowserClip(projectId, clipId, options);
}

// ---------------------------------------------------------------------------
// Browser File Save & Client-Side ZIP Archive Export
// ---------------------------------------------------------------------------

async function saveBlobToUserDevice(
  blob: Blob,
  suggestedName: string,
  mimeType: string,
  extension: string,
  description: string,
): Promise<{ saved: boolean; path?: string; cancelled?: boolean }> {
  if (typeof window !== "undefined" && "showSaveFilePicker" in window) {
    try {
      const picker = (window as unknown as {
        showSaveFilePicker: (opts: {
          suggestedName: string;
          types: Array<{ description: string; accept: Record<string, string[]> }>;
        }) => Promise<{
          createWritable: () => Promise<{
            write: (data: Blob) => Promise<void>;
            close: () => Promise<void>;
          }>;
          name: string;
        }>;
      }).showSaveFilePicker;

      const handle = await picker({
        suggestedName,
        types: [{ description, accept: { [mimeType]: [extension] } }],
      });
      const writable = await handle.createWritable();
      await writable.write(blob);
      await writable.close();
      return { saved: true, path: handle.name };
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        return { saved: false, cancelled: true };
      }
      // Fall through to standard anchor download
    }
  }

  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = suggestedName;
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
  return { saved: true, path: suggestedName };
}

export async function browserSaveClipWithExplorer(
  projectId: string,
  clipIdOrFilename: string,
  defaultFilename?: string,
): Promise<{ saved: boolean; path?: string; cancelled?: boolean }> {
  const filename = clipIdOrFilename.endsWith(".mp4") ? clipIdOrFilename : `${clipIdOrFilename}.mp4`;
  const record = await getBrowserClipBlob(projectId, filename);
  if (!record) {
    throw new Error("Clip file not found in local browser storage.");
  }
  const cleanName = defaultFilename || filename;
  return saveBlobToUserDevice(record.blob, cleanName, "video/mp4", ".mp4", "MP4 Video (*.mp4)");
}

export async function browserSaveAllClipsWithExplorer(
  projectId: string,
): Promise<{ saved: boolean; path?: string; cancelled?: boolean }> {
  const blobs = await listBrowserClipBlobs(projectId);
  if (blobs.length === 0) {
    throw new Error("No rendered clips available to export.");
  }
  const files: Record<string, Uint8Array> = {};
  for (const item of blobs) {
    const buffer = await item.blob.arrayBuffer();
    files[item.filename] = new Uint8Array(buffer);
  }
  // MP4 files are already H.264 compressed, so level 0 store is instant and uses minimal RAM
  const zipped = zipSync(files, { level: 0 });
  const zipArrayBuffer = zipped.buffer.slice(
    zipped.byteOffset,
    zipped.byteOffset + zipped.byteLength,
  ) as ArrayBuffer;
  const zipBlob = new Blob([zipArrayBuffer], { type: "application/zip" });
  return saveBlobToUserDevice(
    zipBlob,
    `${projectId}-clips.zip`,
    "application/zip",
    ".zip",
    "ZIP Archive (*.zip)",
  );
}

// ---------------------------------------------------------------------------
// Custom Watermarks (Pro Perk, Local Browser IndexedDB)
// ---------------------------------------------------------------------------

export async function browserGetWatermarkStatus(): Promise<WatermarkStatus> {
  const [wm, settings] = await Promise.all([
    getBrowserWatermarkBlob(),
    getBrowserWatermarkSettings(),
  ]);
  return {
    has_custom_watermark: Boolean(wm),
    custom_filename: wm?.filename ?? null,
    custom_url: wm ? `browser-watermark://custom?v=${wm.updatedAt}` : null,
    default_available: true,
    position: settings.position,
    opacity: settings.opacity,
  };
}

export async function browserResolveWatermarkImageUrl(customUrl: string | null): Promise<string | null> {
  if (!customUrl) return null;
  if (customUrl.startsWith("browser-watermark://")) {
    return getBrowserWatermarkObjectUrl();
  }
  return customUrl;
}

export async function browserUploadCustomWatermark(
  file: File,
): Promise<{ status: string; filename: string; url: string }> {
  if (!getActivePlanSnapshot().isPro) {
    throw new Error("Custom brand watermarks require Clip Robin Pro.");
  }
  if (!ALLOWED_WATERMARK_TYPES.has(file.type)) {
    throw new Error("Unsupported logo format. Please upload a PNG, JPG, or WebP image.");
  }
  if (file.size <= 0 || file.size > MAX_WATERMARK_BYTES) {
    throw new Error("Watermark image must be between 1 byte and 10 MB.");
  }
  const updatedAt = await saveBrowserWatermarkBlob(file, file.name);
  return {
    status: "success",
    filename: file.name,
    url: `browser-watermark://custom?v=${updatedAt}`,
  };
}

export async function browserUpdateWatermarkSettings(
  position: WatermarkPosition,
  opacity: number,
): Promise<{ status: string; position: WatermarkPosition; opacity: number }> {
  const saved = await saveBrowserWatermarkSettings({ position, opacity });
  return { status: "success", ...saved };
}

export async function browserDeleteCustomWatermark(): Promise<{ status: string; deleted: boolean }> {
  await deleteBrowserWatermarkBlob();
  return { status: "success", deleted: true };
}

// ---------------------------------------------------------------------------
// AI Developer Mode (BYOK Gemini Key, Local Browser Storage)
// ---------------------------------------------------------------------------

export async function browserGetAIDeveloperStatus(): Promise<AIDeveloperStatus> {
  const cfg = getBrowserAIDeveloperConfig();
  const configured = Boolean(cfg.api_key);
  const enabled = configured && cfg.developer_mode;
  return {
    gemini_configured: configured,
    youtube_authenticated: false,
    developer_mode: cfg.developer_mode,
    ai_enabled: enabled,
    reason: !cfg.developer_mode
      ? null
      : configured
        ? null
        : "Add a Gemini API key to enable AI Developer Mode.",
  };
}

export async function browserSaveGeminiApiKey(apiKey: string): Promise<AIDeveloperStatus> {
  const prev = getBrowserAIDeveloperConfig();
  saveBrowserAIDeveloperConfig({
    api_key: apiKey.trim(),
    developer_mode: prev.developer_mode,
  });
  const status = await browserGetAIDeveloperStatus();
  dispatchWindowEvent("cliprobin:ai-status-changed", status);
  return status;
}

export async function browserSetAIDeveloperMode(enabled: boolean): Promise<AIDeveloperStatus> {
  const prev = getBrowserAIDeveloperConfig();
  saveBrowserAIDeveloperConfig({
    api_key: prev.api_key,
    developer_mode: enabled,
  });
  const status = await browserGetAIDeveloperStatus();
  dispatchWindowEvent("cliprobin:ai-status-changed", status);
  return status;
}

export async function browserGetYouTubeStatus(): Promise<YouTubeStatusResponse> {
  return {
    configured: false,
    authenticated: false,
    channel: null,
  };
}
