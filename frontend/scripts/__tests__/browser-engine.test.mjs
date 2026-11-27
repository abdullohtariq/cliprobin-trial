import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));

test("runtime constants point directly to v0.1.33 Windows installer asset", async () => {
  const source = await readFile(new URL("../../src/lib/runtime.ts", import.meta.url), "utf8");
  assert.match(source, /DESKTOP_RELEASE_VERSION\s*=\s*"0\.1\.33"/);
  assert.match(
    source,
    /https:\/\/github\.com\/abdullohtariq\/ClipRobin\/releases\/download\/\$\{DESKTOP_RELEASE_TAG\}\/\$\{DESKTOP_INSTALLER_FILENAME\}/,
  );
  assert.match(source, /Clip\.Robin_\$\{DESKTOP_RELEASE_VERSION\}_x64-setup\.exe/);
  assert.match(source, /triggerDesktopInstallerDownload/);
});

test("browser engine enforces Free vs Pro perks (watermarks, captions, AI hooks)", async () => {
  const source = await readFile(
    new URL("../../src/lib/browser-engine/perks.ts", import.meta.url),
    "utf8",
  );
  assert.match(source, /FREE_ALLOWED_CAPTION_STYLES\s*=\s*new Set<string>\(\["classic",\s*"clean"\]\)/);
  assert.match(source, /showWatermark:\s*true/);
  assert.match(source, /allowCustomWatermark:\s*false/);
  assert.match(source, /generationMode:\s*"random"/);
});

test("desktop download banner is mounted in AppFrame and guarded against Tauri desktop", async () => {
  const banner = await readFile(
    new URL("../../src/components/desktop-download-banner.tsx", import.meta.url),
    "utf8",
  );
  const frame = await readFile(new URL("../../app/app-frame.tsx", import.meta.url), "utf8");
  assert.match(banner, /if \(isDesktopRuntime\(\)\) return;/);
  assert.match(banner, /Desktop app is faster/);
  assert.match(banner, /DESKTOP_INSTALLER_URL/);
  assert.match(banner, /triggerDesktopInstallerDownload/);
  assert.match(frame, /<DesktopDownloadBanner \/>/);
});

test("hosted Gemini hook analyzer uses shared cliprobin-billing edge function and updates usage", async () => {
  const analyzer = await readFile(
    new URL("../../src/lib/browser-engine/analyzer.ts", import.meta.url),
    "utf8",
  );
  assert.match(analyzer, /accountClient\.functions\.invoke/);
  assert.match(analyzer, /"cliprobin-billing"/);
  assert.match(analyzer, /action:\s*"hooks"/);
  assert.match(analyzer, /cliprobin:hook-usage-changed/);
});

test("bundled caption fonts and YuNet ONNX model are staged in frontend/public", async () => {
  const expectedAssets = [
    "public/fonts/Montserrat-Bold.ttf",
    "public/fonts/Montserrat-Black.ttf",
    "public/fonts/Anton-Regular.ttf",
    "public/fonts/Poppins-Bold.ttf",
    "public/fonts/NotoSansArabic-Bold.ttf",
    "public/fonts/NotoSansDevanagari-Bold.ttf",
    "public/models/face_detection_yunet_2023mar.onnx",
  ];
  for (const rel of expectedAssets) {
    const buf = await readFile(`${root}/${rel}`);
    assert.ok(buf.byteLength > 1000, `Expected staged browser asset ${rel} to be non-empty`);
  }
});
