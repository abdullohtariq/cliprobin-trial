import type { CaptionAnimation, FramingMode } from "@/src/lib/api";
import { withBasePath } from "@/src/lib/runtime";
import { getBrowserCaptionStyle, type BrowserCaptionStyleSpec } from "./caption-styles-spec";
import type { TranscriptSegment } from "./fast-interval";

export interface CaptionChunkWord {
  text: string;
  start: number; // clip-relative seconds
  end: number;   // clip-relative seconds
}

export interface CaptionChunk {
  start: number;
  end: number;
  words: CaptionChunkWord[];
  isRtl: boolean;
}

const FONT_MANIFEST: Array<{ family: string; file: string; weight: string }> = [
  { family: "ClipRobinMontserratBold", file: "Montserrat-Bold.ttf", weight: "700" },
  { family: "ClipRobinMontserratBlack", file: "Montserrat-Black.ttf", weight: "900" },
  { family: "ClipRobinAnton", file: "Anton-Regular.ttf", weight: "400" },
  { family: "ClipRobinPoppinsBold", file: "Poppins-Bold.ttf", weight: "700" },
  { family: "ClipRobinArabic", file: "NotoSansArabic-Bold.ttf", weight: "700" },
  { family: "ClipRobinDevanagari", file: "NotoSansDevanagari-Bold.ttf", weight: "700" },
];

let fontsLoadedPromise: Promise<void> | null = null;

export function ensureCaptionFontsLoaded(): Promise<void> {
  if (typeof document === "undefined" || typeof FontFace === "undefined") {
    return Promise.resolve();
  }
  if (!fontsLoadedPromise) {
    fontsLoadedPromise = (async () => {
      await Promise.all(
        FONT_MANIFEST.map(async (entry) => {
          try {
            const face = new FontFace(entry.family, `url(${withBasePath(`/fonts/${entry.file}`)})`, {
              weight: entry.weight,
              style: "normal",
            });
            const loaded = await face.load();
            document.fonts.add(loaded);
          } catch {
            // Fall back gracefully to system fonts if a font file cannot load
          }
        }),
      );
      await document.fonts.ready.catch(() => {});
    })();
  }
  return fontsLoadedPromise;
}

function containsRtl(text: string): boolean {
  return /[\u0590-\u05FF\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]/.test(text);
}

function containsDevanagari(text: string): boolean {
  return /[\u0900-\u097F]/.test(text);
}

/**
 * Extracts clip-relative words from transcript segments and groups them into
 * punchy 2-word chunks with short gap bridging (matching desktop ass_captions.py).
 */
export function buildCaptionChunks(
  segments: TranscriptSegment[],
  clipStart: number,
  clipEnd: number,
  wordsPerChunk = 2,
): CaptionChunk[] {
  const words: CaptionChunkWord[] = [];

  for (const segment of segments) {
    if (segment.end <= clipStart || segment.start >= clipEnd) continue;

    if (Array.isArray(segment.words) && segment.words.length > 0) {
      for (const w of segment.words) {
        const clean = (w.word || "").trim();
        if (!clean || w.end <= clipStart || w.start >= clipEnd) continue;
        words.push({
          text: clean,
          start: Math.max(0, w.start - clipStart),
          end: Math.min(clipEnd - clipStart, Math.max(w.start - clipStart + 0.06, w.end - clipStart)),
        });
      }
    } else {
      const tokens = segment.text.trim().split(/\s+/).filter(Boolean);
      if (tokens.length === 0) continue;
      const segStart = Math.max(clipStart, segment.start);
      const segEnd = Math.min(clipEnd, segment.end);
      const step = Math.max(0.08, (segEnd - segStart) / tokens.length);
      for (let i = 0; i < tokens.length; i++) {
        const ws = segStart + i * step - clipStart;
        const we = Math.min(clipEnd - clipStart, ws + step);
        words.push({
          text: tokens[i],
          start: Math.max(0, ws),
          end: Math.max(ws + 0.05, we),
        });
      }
    }
  }

  const chunks: CaptionChunk[] = [];
  for (let i = 0; i < words.length; i += wordsPerChunk) {
    const group = words.slice(i, i + wordsPerChunk);
    if (group.length === 0) continue;
    const text = group.map((w) => w.text).join(" ");
    chunks.push({
      start: group[0].start,
      end: group[group.length - 1].end,
      words: group,
      isRtl: containsRtl(text),
    });
  }

  // Bridge short gaps (<= 0.35s) between consecutive chunks so captions don't flicker
  for (let i = 0; i < chunks.length - 1; i++) {
    const gap = chunks[i + 1].start - chunks[i].end;
    if (gap > 0 && gap <= 0.35) {
      chunks[i].end = chunks[i + 1].start;
      const lastWord = chunks[i].words[chunks[i].words.length - 1];
      if (lastWord) lastWord.end = chunks[i].end;
    }
  }

  return chunks;
}

function hexToRgba(hex: string, alpha: number): string {
  const clean = hex.replace("#", "").trim();
  const full = clean.length === 3
    ? clean.split("").map((c) => c + c).join("")
    : clean.padEnd(6, "0").slice(0, 6);
  const r = parseInt(full.slice(0, 2), 16) || 0;
  const g = parseInt(full.slice(2, 4), 16) || 0;
  const b = parseInt(full.slice(4, 6), 16) || 0;
  return `rgba(${r}, ${g}, ${b}, ${Math.max(0, Math.min(1, alpha))})`;
}

function resolveFontString(spec: BrowserCaptionStyleSpec, sampleText: string, sizePx: number): string {
  let family = `${spec.fontFamily}, Inter, system-ui, sans-serif`;
  if (containsRtl(sampleText)) {
    family = `ClipRobinArabic, ${family}`;
  } else if (containsDevanagari(sampleText)) {
    family = `ClipRobinDevanagari, ${family}`;
  }
  const italicPrefix = spec.italic ? "italic " : "";
  return `${italicPrefix}${spec.fontWeight} ${Math.round(sizePx)}px ${family}`;
}

function getCaptionBaselineY(framingMode: FramingMode, canvasHeight: number): number {
  if (framingMode === "standard") return Math.round(canvasHeight * 0.72);
  if (framingMode === "square_rounded") return Math.round(canvasHeight * 0.81);
  return Math.round(canvasHeight * 0.77); // true_9_16 TikTok/Shorts safe zone
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

export function drawCaptionOverlay(
  ctx: CanvasRenderingContext2D,
  options: {
    chunks: CaptionChunk[];
    timeSeconds: number;
    styleId: string;
    animation: CaptionAnimation | null;
    framingMode: FramingMode;
    canvasWidth: number;
    canvasHeight: number;
  },
): void {
  const { chunks, timeSeconds, styleId, animation, framingMode, canvasWidth, canvasHeight } = options;
  const activeChunk = chunks.find((c) => timeSeconds >= c.start && timeSeconds <= c.end);
  if (!activeChunk) return;

  const spec = getBrowserCaptionStyle(styleId);
  const effectiveAnim: CaptionAnimation =
    spec.id === "classic"
      ? "pop"
      : animation && spec.allowedAnimations.includes(animation)
        ? animation
        : spec.defaultAnimation;

  const displayWords = activeChunk.words.map((w) => ({
    ...w,
    display: spec.textCase === "upper" ? w.text.toUpperCase() : w.text,
  }));
  const fullText = displayWords.map((w) => w.display).join(" ");

  ctx.save();
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  if ("direction" in ctx) {
    ctx.direction = activeChunk.isRtl ? "rtl" : "ltr";
  }

  let fontSize = spec.fontSize;
  const maxWidth = canvasWidth - 88;
  ctx.font = resolveFontString(spec, fullText, fontSize);
  const spaceWidth = ctx.measureText(" ").width;

  const measureLineWidth = (size: number) => {
    ctx.font = resolveFontString(spec, fullText, size);
    const sp = ctx.measureText(" ").width;
    const extraSpacing = spec.letterSpacing * Math.max(0, fullText.length - 1);
    let total = extraSpacing;
    for (let i = 0; i < displayWords.length; i++) {
      total += ctx.measureText(displayWords[i].display).width;
      if (i < displayWords.length - 1) total += sp;
    }
    return total;
  };

  let totalWidth = measureLineWidth(fontSize);
  while (totalWidth > maxWidth && fontSize > 28) {
    fontSize -= 2;
    totalWidth = measureLineWidth(fontSize);
  }
  ctx.font = resolveFontString(spec, fullText, fontSize);

  const centerX = canvasWidth / 2;
  const baseY = getCaptionBaselineY(framingMode, canvasHeight);
  const chunkElapsed = Math.max(0, timeSeconds - activeChunk.start);

  // Chunk-level entrance transform for Fade / Glide
  let chunkAlpha = 1;
  let chunkScale = 1;
  let chunkOffsetY = 0;
  if (effectiveAnim === "fade") {
    const p = Math.min(1, chunkElapsed / 0.12);
    chunkAlpha = p;
    chunkScale = 0.95 + 0.05 * p;
  } else if (effectiveAnim === "glide") {
    const p = Math.min(1, chunkElapsed / 0.16);
    chunkAlpha = p;
    chunkOffsetY = (1 - p) * 14;
  }

  ctx.globalAlpha = chunkAlpha;
  ctx.translate(centerX, baseY + chunkOffsetY);
  ctx.scale(chunkScale, chunkScale);

  // Boxed background (classic, pill, sticker, marker, podcast, dark_tag)
  if (spec.borderStyle === 3 && spec.boxOpacity > 0) {
    const padX = spec.id === "pill" ? 28 : 22;
    const padY = 14;
    const boxW = totalWidth + padX * 2;
    const boxH = fontSize * 1.24 + padY * 2;
    const radius = spec.id === "pill" ? boxH / 2 : 14;

    if (spec.shadowDepth > 0) {
      ctx.save();
      ctx.shadowColor = "rgba(0,0,0,0.45)";
      ctx.shadowBlur = 12;
      ctx.shadowOffsetY = 4;
      ctx.fillStyle = hexToRgba(spec.boxColor, spec.boxOpacity);
      drawRoundedRect(ctx, -boxW / 2, -boxH / 2, boxW, boxH, radius);
      ctx.fill();
      ctx.restore();
    } else {
      ctx.fillStyle = hexToRgba(spec.boxColor, spec.boxOpacity);
      drawRoundedRect(ctx, -boxW / 2, -boxH / 2, boxW, boxH, radius);
      ctx.fill();
    }
  }

  // Render each word with per-word highlight & animation
  let cursorX = -totalWidth / 2;
  const actualSpace = ctx.measureText(" ").width || spaceWidth;

  for (let i = 0; i < displayWords.length; i++) {
    const w = displayWords[i];
    const wordWidth = ctx.measureText(w.display).width;
    const isActive = timeSeconds >= w.start && timeSeconds <= w.end;
    const isSung = timeSeconds > w.end;
    const wordElapsed = Math.max(0, timeSeconds - w.start);

    let wordScale = 1;
    let wordOffsetY = 0;
    if (isActive && effectiveAnim === "pop") {
      if (wordElapsed < 0.1) {
        wordScale = 0.72 + (wordElapsed / 0.1) * 0.43; // 0.72 -> 1.15
      } else if (wordElapsed < 0.2) {
        wordScale = 1.15 - ((wordElapsed - 0.1) / 0.1) * 0.15; // 1.15 -> 1.0
      }
    } else if (isActive && effectiveAnim === "grow") {
      if (wordElapsed < 0.15) {
        wordScale = 1.0 + (wordElapsed / 0.15) * 0.14;
      } else if (wordElapsed < 0.3) {
        wordScale = 1.14 - ((wordElapsed - 0.15) / 0.15) * 0.14;
      }
    } else if (isActive && effectiveAnim === "glide") {
      const p = Math.min(1, wordElapsed / 0.14);
      wordOffsetY = (1 - p) * 6;
    }

    const useAccent =
      spec.accentColor &&
      (effectiveAnim === "sweep" ? isActive || isSung : isActive);
    const fillColor = useAccent && spec.accentColor ? spec.accentColor : spec.primaryColor;

    ctx.save();
    ctx.translate(cursorX + wordWidth / 2, wordOffsetY);
    ctx.scale(wordScale, wordScale);
    ctx.textAlign = "center";

    // Glow / shadow
    if (spec.id === "neon") {
      ctx.shadowColor = spec.outlineColor;
      ctx.shadowBlur = 16;
      ctx.shadowOffsetX = 0;
      ctx.shadowOffsetY = 0;
    } else if (spec.shadowDepth > 0 && spec.borderStyle !== 3) {
      ctx.shadowColor = hexToRgba(spec.shadowColor, 0.9);
      ctx.shadowBlur = spec.shadowDepth * 2.5;
      ctx.shadowOffsetX = 0;
      ctx.shadowOffsetY = spec.shadowDepth;
    }

    // Stroke outline for non-boxed styles
    if (spec.borderStyle === 1 && spec.outlineWidth > 0) {
      ctx.lineJoin = "round";
      ctx.miterLimit = 2;
      ctx.lineWidth = spec.outlineWidth * 2.2;
      ctx.strokeStyle = spec.outlineColor;
      ctx.strokeText(w.display, 0, 0);
    }

    ctx.fillStyle = fillColor;
    ctx.fillText(w.display, 0, 0);
    ctx.restore();

    cursorX += wordWidth + actualSpace;
  }

  ctx.restore();
}

export function drawTopLineHook(
  ctx: CanvasRenderingContext2D,
  options: {
    text: string;
    framingMode: FramingMode;
    canvasWidth: number;
    canvasHeight: number;
  },
): void {
  const clean = options.text.trim();
  if (!clean) return;

  ctx.save();
  const fontSize = 36;
  ctx.font = `800 ${fontSize}px ClipRobinMontserratBold, Inter, system-ui, sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";

  const maxLineWidth = options.canvasWidth - 96;
  const words = clean.split(/\s+/);
  const lines: string[] = [];
  let currentLine = "";

  for (const word of words) {
    const candidate = currentLine ? `${currentLine} ${word}` : word;
    if (ctx.measureText(candidate).width > maxLineWidth && currentLine) {
      lines.push(currentLine);
      currentLine = word;
    } else {
      currentLine = candidate;
    }
  }
  if (currentLine) lines.push(currentLine);
  const visibleLines = lines.slice(0, 3);

  const lineHeight = fontSize * 1.28;
  const centerY =
    options.framingMode === "standard"
      ? Math.round(options.canvasHeight * 0.24)
      : options.framingMode === "square_rounded"
        ? Math.round(options.canvasHeight * 0.16)
        : Math.round(options.canvasHeight * 0.15);

  const blockHeight = visibleLines.length * lineHeight;
  const maxWidth = Math.max(...visibleLines.map((l) => ctx.measureText(l).width));

  if (options.framingMode !== "true_9_16") {
    ctx.fillStyle = "rgba(9, 9, 11, 0.78)";
    drawRoundedRect(
      ctx,
      options.canvasWidth / 2 - maxWidth / 2 - 24,
      centerY - blockHeight / 2 - 14,
      maxWidth + 48,
      blockHeight + 28,
      16,
    );
    ctx.fill();
  }

  ctx.lineJoin = "round";
  ctx.lineWidth = 6;
  ctx.strokeStyle = "#000000";
  ctx.fillStyle = "#FFFFFF";

  visibleLines.forEach((line, idx) => {
    const y = centerY - blockHeight / 2 + lineHeight * (idx + 0.5);
    ctx.strokeText(line, options.canvasWidth / 2, y);
    ctx.fillText(line, options.canvasWidth / 2, y);
  });

  ctx.restore();
}
