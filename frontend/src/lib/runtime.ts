import { isTauri } from "@tauri-apps/api/core";

export const DESKTOP_RELEASE_VERSION = "0.1.33";
export const DESKTOP_RELEASE_TAG = `v${DESKTOP_RELEASE_VERSION}`;
export const DESKTOP_RELEASE_PAGE_URL =
  `https://github.com/abdullohtariq/ClipRobin/releases/tag/${DESKTOP_RELEASE_TAG}`;
export const DESKTOP_INSTALLER_FILENAME = `Clip.Robin_${DESKTOP_RELEASE_VERSION}_x64-setup.exe`;
export const DESKTOP_INSTALLER_URL =
  `https://github.com/abdullohtariq/ClipRobin/releases/download/${DESKTOP_RELEASE_TAG}/${DESKTOP_INSTALLER_FILENAME}`;

const RAW_BASE_PATH = (
  process.env.NEXT_PUBLIC_BASE_PATH ||
  process.env.NEXT_PUBLIC_CLIPROBIN_ACCOUNT_BASE_PATH ||
  ""
).trim();

export const APP_BASE_PATH = RAW_BASE_PATH
  ? `/${RAW_BASE_PATH.replace(/^\/+|\/+$/g, "")}`
  : "";

export function withBasePath(assetPath: string): string {
  if (!assetPath) return APP_BASE_PATH || "/";
  if (/^(https?:|blob:|data:)/i.test(assetPath)) return assetPath;
  const normalized = assetPath.startsWith("/") ? assetPath : `/${assetPath}`;
  return `${APP_BASE_PATH}${normalized}`;
}

export function isDesktopRuntime(): boolean {
  return typeof window !== "undefined" && isTauri();
}

/**
 * Returns true when Clip Robin should run 100% locally in the browser
 * (WebCodecs + Canvas + Transformers.js Whisper + IndexedDB), calling the
 * cloud only for Supabase Auth/Billing and hosted Gemini Hook Finder.
 *
 * Desktop (Tauri) always uses the native FastAPI sidecar.
 * Developers can opt into a local FastAPI backend from a browser tab by setting
 * NEXT_PUBLIC_CLIPROBIN_USE_LOCAL_BACKEND=1.
 */
export function isBrowserEngineEnabled(): boolean {
  if (typeof window === "undefined") {
    return false;
  }
  if (isTauri()) {
    return false;
  }
  if (process.env.NEXT_PUBLIC_CLIPROBIN_USE_LOCAL_BACKEND === "1") {
    return false;
  }
  return true;
}

/**
 * Starts downloading the Windows desktop installer immediately without navigating
 * away from the current Studio tab.
 */
export function triggerDesktopInstallerDownload(): void {
  if (typeof document === "undefined") return;
  const link = document.createElement("a");
  link.href = DESKTOP_INSTALLER_URL;
  link.download = DESKTOP_INSTALLER_FILENAME;
  link.rel = "noopener noreferrer";
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}
