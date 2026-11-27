export interface TranscriptWord {
  word: string;
  start: number;
  end: number;
}

export interface TranscriptSegment {
  start: number;
  end: number;
  text: string;
  words?: TranscriptWord[];
}

export interface TranscriptDocument {
  segments: TranscriptSegment[];
  text: string;
  language: string;
  duration: number;
  covered_duration: number;
  is_complete: boolean;
  has_audio: boolean;
}

export interface AnalyzedClipSpec {
  id: string;
  title: string;
  start: number;
  end: number;
  score?: number;
  reason: string;
  selection_method: "interval" | "time_slice" | "ai";
  top_line?: string;
}

export const MIN_CLIP_SECONDS = 20.0;
export const MAX_CLIP_SECONDS = 60.0;
export const MOCK_ANALYZER_VERSION = 2;

export function normalizeSegments(segments: TranscriptSegment[]): TranscriptSegment[] {
  const normalized: TranscriptSegment[] = [];
  for (const segment of segments) {
    if (!segment || typeof segment !== "object") {
      continue;
    }
    const start = Number(segment.start);
    const end = Number(segment.end);
    const text = typeof segment.text === "string" ? segment.text.trim() : "";
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || !text) {
      continue;
    }
    normalized.push({
      start,
      end,
      text,
      words: Array.isArray(segment.words) ? segment.words : undefined,
    });
  }

  normalized.sort((a, b) => a.start - b.start);

  let previousEnd = 0;
  for (const segment of normalized) {
    if (segment.start < previousEnd) {
      segment.start = previousEnd;
      if (segment.end <= segment.start) {
        segment.end = Number((segment.start + 0.05).toFixed(3));
      }
    }
    previousEnd = segment.end;
  }

  return normalized;
}

/**
 * Exact browser TypeScript port of backend/app/services/mock_analyzer.py.
 * Supports both speech-based Fast Interval chunking and silent-video Time Slice cuts.
 */
export function createFastIntervalAnalysis(options: {
  segments: TranscriptSegment[];
  durationSeconds: number;
  maxClipSeconds?: number;
  maxClips?: number | null;
}): { analyzer_version: number; clips: AnalyzedClipSpec[] } {
  const maxClipSeconds = Math.max(4.0, Number(options.maxClipSeconds ?? MAX_CLIP_SECONDS));
  const maxClips =
    typeof options.maxClips === "number" && options.maxClips > 0 ? Math.floor(options.maxClips) : null;
  const normalized = normalizeSegments(options.segments || []);
  const clips: AnalyzedClipSpec[] = [];

  if (normalized.length === 0) {
    const duration = Math.max(0, Number(options.durationSeconds || 0));
    if (duration <= 0.5) {
      throw new Error("Source video duration is too short to generate clips.");
    }
    let cursor = 0;
    const step = maxClipSeconds;
    while (cursor < duration - 0.5) {
      if (maxClips !== null && clips.length >= maxClips) {
        break;
      }
      let clipEnd = Math.min(duration, cursor + step);
      if (
        duration - clipEnd < Math.min(4.0, step * 0.25) &&
        duration - cursor <= step * 1.15
      ) {
        clipEnd = duration;
      }
      if (clipEnd - cursor < 1.0 && clips.length > 0) {
        break;
      }
      const idx = clips.length + 1;
      clips.push({
        id: `clip_${String(idx).padStart(3, "0")}`,
        title: `Segment ${idx} (${Math.floor(cursor)}s–${Math.round(clipEnd)}s)`,
        start: Number(cursor.toFixed(3)),
        end: Number(clipEnd.toFixed(3)),
        selection_method: "time_slice",
        reason: "Time-based slice (no detected speech track).",
      });
      cursor = clipEnd;
    }
  } else {
    let index = 0;
    const effectiveMinClipSeconds = Math.min(MIN_CLIP_SECONDS, maxClipSeconds * 0.5);

    while (index < normalized.length) {
      if (maxClips !== null && clips.length >= maxClips) {
        break;
      }

      const startIndex = index;
      const startTime = normalized[startIndex].start;
      index += 1;

      while (index < normalized.length) {
        const candidateEnd = normalized[index].end;
        const currentDuration = candidateEnd - startTime;
        if (currentDuration > maxClipSeconds) {
          break;
        }
        index += 1;
        if (currentDuration >= maxClipSeconds) {
          break;
        }
      }

      const selected = normalized.slice(startIndex, index);
      const remainingDuration =
        index < normalized.length
          ? normalized[normalized.length - 1].end - normalized[index].start
          : 0;
      if (
        index < normalized.length &&
        remainingDuration < effectiveMinClipSeconds &&
        normalized[index - 1].end - startTime + remainingDuration <= maxClipSeconds
      ) {
        selected.push(...normalized.slice(index));
        index = normalized.length;
      }

      const combinedTitle = selected
        .map((s) => s.text)
        .join(" ")
        .slice(0, 80)
        .trim();
      const idx = clips.length + 1;
      clips.push({
        id: `clip_${String(idx).padStart(3, "0")}`,
        title: combinedTitle || `Clip ${idx}`,
        start: Number(selected[0].start.toFixed(3)),
        end: Number(selected[selected.length - 1].end.toFixed(3)),
        selection_method: "interval",
        reason: "Evenly spaced slice across transcript segments (Fast Interval).",
      });
    }
  }

  return {
    analyzer_version: MOCK_ANALYZER_VERSION,
    clips,
  };
}
