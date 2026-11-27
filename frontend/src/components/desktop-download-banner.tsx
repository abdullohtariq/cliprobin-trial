"use client";

import { useEffect, useState } from "react";
import {
  DESKTOP_INSTALLER_FILENAME,
  DESKTOP_INSTALLER_URL,
  DESKTOP_RELEASE_PAGE_URL,
  DESKTOP_RELEASE_VERSION,
  isDesktopRuntime,
  triggerDesktopInstallerDownload,
} from "@/src/lib/runtime";

const DISMISS_KEY = "cliprobin.desktop_banner_dismissed";

export function DesktopDownloadBanner() {
  const [visible, setVisible] = useState(false);
  const [downloading, setDownloading] = useState(false);

  useEffect(() => {
    if (isDesktopRuntime()) return;
    try {
      if (sessionStorage.getItem(DISMISS_KEY) === "1") return;
    } catch {
      // ignore storage errors
    }
    setVisible(true);
  }, []);

  if (!visible) return null;

  const handleDownloadClick = (e: React.MouseEvent<HTMLAnchorElement>) => {
    e.preventDefault();
    setDownloading(true);
    triggerDesktopInstallerDownload();
    window.setTimeout(() => setDownloading(false), 3500);
  };

  const handleDismiss = () => {
    setVisible(false);
    try {
      sessionStorage.setItem(DISMISS_KEY, "1");
    } catch {
      // ignore
    }
  };

  return (
    <aside
      aria-label="Download Clip Robin Desktop App"
      className="border-b border-emerald-500/20 bg-gradient-to-r from-emerald-950/60 via-[#121215] to-[#121215] px-4 py-2.5 md:px-6"
    >
      <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-2.5">
        <div className="flex min-w-0 items-center gap-2.5 text-xs">
          <span
            aria-hidden="true"
            className="inline-flex size-6 shrink-0 items-center justify-center rounded-lg border border-emerald-500/30 bg-emerald-500/15 text-emerald-300 font-bold"
          >
            ⚡
          </span>
          <p className="min-w-0 text-zinc-200 leading-snug">
            <span className="font-semibold text-white">Desktop app is faster</span>
            <span className="text-zinc-300">
              {" "}— try native Windows processing now (GPU speed, YouTube links &amp; synced account).
            </span>
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <a
            href={DESKTOP_INSTALLER_URL}
            download={DESKTOP_INSTALLER_FILENAME}
            onClick={handleDownloadClick}
            className="inline-flex min-h-[32px] items-center gap-1.5 rounded-lg bg-[#10b981] hover:bg-[#059669] px-3 py-1.5 text-xs font-bold text-zinc-950 transition-colors focus-ring cursor-pointer"
          >
            <svg className="size-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 3v12m0 0-4-4m4 4 4-4M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />
            </svg>
            <span>{downloading ? "Downloading…" : `Download v${DESKTOP_RELEASE_VERSION}`}</span>
          </a>

          <a
            href={DESKTOP_RELEASE_PAGE_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="hidden sm:inline-flex min-h-[32px] items-center rounded-lg border border-zinc-700/80 bg-[#18181c] hover:bg-[#202026] px-2.5 py-1.5 text-xs font-medium text-zinc-300 hover:text-white transition-colors focus-ring"
          >
            Release notes
          </a>

          <button
            type="button"
            onClick={handleDismiss}
            aria-label="Dismiss desktop app banner"
            className="inline-flex size-8 items-center justify-center rounded-lg text-zinc-400 hover:bg-zinc-800/80 hover:text-white transition-colors focus-ring cursor-pointer"
          >
            ✕
          </button>
        </div>
      </div>
    </aside>
  );
}
