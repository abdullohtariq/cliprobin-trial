import type { AccountPlan } from "@/src/lib/account";

export const FREE_ALLOWED_CAPTION_STYLES = new Set<string>(["classic", "clean"]);

export interface PlanSnapshot {
  accountId: string | null;
  isPro: boolean;
  plan: AccountPlan | null;
}

let activePlanSnapshot: PlanSnapshot = {
  accountId: null,
  isPro: false,
  plan: null,
};

export function setActivePlanSnapshot(snapshot: PlanSnapshot): void {
  activePlanSnapshot = snapshot;
}

export function getActivePlanSnapshot(): PlanSnapshot {
  return activePlanSnapshot;
}

export interface PlanEnforcementInput {
  isPro: boolean;
  captionStyle?: string | null;
  showWatermark?: boolean;
  generationMode?: "random" | "ai";
  hasByokKey?: boolean;
  hasHostedCredits?: boolean;
}

export interface PlanEnforcementResult {
  captionStyle: string;
  showWatermark: boolean;
  allowCustomWatermark: boolean;
  generationMode: "random" | "ai";
  downgradedReasons: string[];
}

/**
 * Server-parity perk gate for the in-browser engine.
 * Free users always keep the default Clip Robin watermark, Classic/Clean captions,
 * and Fast Interval selection. Pro users unlock watermark removal/custom logos,
 * all 18 caption styles, and Gemini AI Hook Finder (included credits or BYOK).
 */
export function enforcePlanPerks(input: PlanEnforcementInput): PlanEnforcementResult {
  const downgradedReasons: string[] = [];
  const rawStyle = (input.captionStyle || "classic").trim().toLowerCase();
  const normalizedStyle =
    rawStyle === "bold_emerald"
      ? "robin"
      : rawStyle === "clean_gold"
        ? "clean"
        : rawStyle;

  if (!input.isPro) {
    let captionStyle = normalizedStyle;
    if (!FREE_ALLOWED_CAPTION_STYLES.has(captionStyle)) {
      captionStyle = "classic";
      downgradedReasons.push("Pro caption style reset to Classic on Free plan");
    }

    if (input.showWatermark === false) {
      downgradedReasons.push("Watermark removal requires Clip Robin Pro");
    }

    let generationMode: "random" | "ai" = "random";
    if (input.generationMode === "ai") {
      generationMode = "random";
      downgradedReasons.push("Gemini AI Hook Finder requires Clip Robin Pro");
    }

    return {
      captionStyle,
      showWatermark: true,
      allowCustomWatermark: false,
      generationMode,
      downgradedReasons,
    };
  }

  let generationMode: "random" | "ai" = input.generationMode === "ai" ? "ai" : "random";
  if (generationMode === "ai" && !input.hasByokKey && !input.hasHostedCredits) {
    generationMode = "random";
    downgradedReasons.push("No Gemini Hook Finder credits or API key available");
  }

  return {
    captionStyle: normalizedStyle || "classic",
    showWatermark: input.showWatermark ?? true,
    allowCustomWatermark: true,
    generationMode,
    downgradedReasons,
  };
}
