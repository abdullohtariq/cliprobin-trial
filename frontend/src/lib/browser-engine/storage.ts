import type { Clip, Project, ProjectGenerationOptions, WatermarkPosition } from "@/src/lib/api";
import type { TranscriptDocument } from "./fast-interval";

const DB_NAME = "cliprobin_browser_studio_v1";
const DB_VERSION = 1;

const STORE_PROJECTS = "projects";
const STORE_SOURCES = "sources";
const STORE_TRANSCRIPTS = "transcripts";
const STORE_ANALYSES = "analyses";
const STORE_CLIPS = "clips";
const STORE_META = "meta";

export interface StoredProjectRecord {
  project_id: string;
  project_uid: string;
  title: string;
  created_at: string;
  source_type: string;
  source_name: string;
  source_duration: number;
  clips: Clip[];
  generation_options?: ProjectGenerationOptions;
}

export interface StoredClipBlob {
  key: string; // `${project_id}/${filename}`
  project_id: string;
  filename: string;
  blob: Blob;
  version: string;
  updated_at: number;
}

export interface StoredAnalysisRecord {
  project_id: string;
  analyzer_version: number;
  clips: Array<{
    id: string;
    title: string;
    start: number;
    end: number;
    score?: number;
    reason?: string;
    selection_method?: string;
    top_line?: string;
  }>;
  generation_mode?: "random" | "ai";
  requested_generation_mode?: "random" | "ai";
  applied_generation_mode?: "random" | "ai";
  ai_provider?: string | null;
  ai_model?: string | null;
  ai_fallback_reason?: string | null;
}

export interface StoredWatermarkSettings {
  position: WatermarkPosition;
  opacity: number;
}

export interface StoredAIDeveloperConfig {
  api_key: string;
  developer_mode: boolean;
}

let dbPromise: Promise<IDBDatabase> | null = null;
const clipObjectUrlCache = new Map<string, string>();
let watermarkObjectUrl: string | null = null;

function openDatabase(): Promise<IDBDatabase> {
  if (typeof indexedDB === "undefined") {
    return Promise.reject(new Error("IndexedDB is unavailable in this browser."));
  }
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_PROJECTS)) {
          db.createObjectStore(STORE_PROJECTS, { keyPath: "project_id" });
        }
        if (!db.objectStoreNames.contains(STORE_SOURCES)) {
          db.createObjectStore(STORE_SOURCES);
        }
        if (!db.objectStoreNames.contains(STORE_TRANSCRIPTS)) {
          db.createObjectStore(STORE_TRANSCRIPTS);
        }
        if (!db.objectStoreNames.contains(STORE_ANALYSES)) {
          db.createObjectStore(STORE_ANALYSES);
        }
        if (!db.objectStoreNames.contains(STORE_CLIPS)) {
          const clipStore = db.createObjectStore(STORE_CLIPS, { keyPath: "key" });
          clipStore.createIndex("by_project", "project_id", { unique: false });
        }
        if (!db.objectStoreNames.contains(STORE_META)) {
          db.createObjectStore(STORE_META);
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => {
        dbPromise = null;
        reject(request.error ?? new Error("Failed to open local browser storage."));
      };
    });
  }
  return dbPromise;
}

function txRequest<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB operation failed."));
  });
}

function waitTx(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed."));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted."));
  });
}

export async function createBrowserProject(params: {
  sourceBlob: Blob;
  sourceName: string;
  sourceDuration: number;
  title?: string;
}): Promise<StoredProjectRecord> {
  const db = await openDatabase();
  const tx = db.transaction([STORE_META, STORE_PROJECTS, STORE_SOURCES], "readwrite");
  const metaStore = tx.objectStore(STORE_META);
  const projectStore = tx.objectStore(STORE_PROJECTS);
  const sourceStore = tx.objectStore(STORE_SOURCES);

  const currentSeq = (await txRequest<number | undefined>(metaStore.get("next_project_seq"))) ?? 1;
  const projectId = `project_${String(currentSeq).padStart(3, "0")}`;
  metaStore.put(currentSeq + 1, "next_project_seq");

  const defaultTitle = params.title?.trim() || params.sourceName.replace(/\.[^.]+$/, "") || projectId;
  const record: StoredProjectRecord = {
    project_id: projectId,
    project_uid: typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `${Date.now()}_${Math.random().toString(36).slice(2)}`,
    title: defaultTitle,
    created_at: new Date().toISOString(),
    source_type: "Local Video",
    source_name: params.sourceName,
    source_duration: params.sourceDuration,
    clips: [],
  };

  projectStore.put(record);
  sourceStore.put(params.sourceBlob, projectId);
  await waitTx(tx);
  return record;
}

export async function getBrowserProject(projectId: string): Promise<StoredProjectRecord | null> {
  const db = await openDatabase();
  const tx = db.transaction(STORE_PROJECTS, "readonly");
  const result = await txRequest<StoredProjectRecord | undefined>(
    tx.objectStore(STORE_PROJECTS).get(projectId),
  );
  return result ?? null;
}

export async function saveBrowserProject(record: StoredProjectRecord): Promise<void> {
  const db = await openDatabase();
  const tx = db.transaction(STORE_PROJECTS, "readwrite");
  tx.objectStore(STORE_PROJECTS).put(record);
  await waitTx(tx);
}

export async function listBrowserProjects(): Promise<Project[]> {
  const db = await openDatabase();
  const tx = db.transaction(STORE_PROJECTS, "readonly");
  const records = await txRequest<StoredProjectRecord[]>(tx.objectStore(STORE_PROJECTS).getAll());
  return records
    .sort((a, b) => a.project_id.localeCompare(b.project_id))
    .map((rec) => ({
      project_id: rec.project_id,
      title: rec.title || rec.project_id,
      created_at: rec.created_at,
      source_type: rec.source_type || "Local Video",
      clips: Array.isArray(rec.clips) ? rec.clips.length : 0,
      status: rec.clips && rec.clips.length > 0 ? "Ready" : "Created",
    }));
}

export async function updateBrowserProjectTitle(projectId: string, title: string): Promise<string> {
  const project = await getBrowserProject(projectId);
  if (!project) throw new Error("Project not found");
  const cleaned = title.trim();
  project.title = cleaned;
  await saveBrowserProject(project);
  return cleaned;
}

export async function deleteBrowserProject(projectId: string): Promise<void> {
  const db = await openDatabase();
  const tx = db.transaction(
    [STORE_PROJECTS, STORE_SOURCES, STORE_TRANSCRIPTS, STORE_ANALYSES, STORE_CLIPS],
    "readwrite",
  );
  tx.objectStore(STORE_PROJECTS).delete(projectId);
  tx.objectStore(STORE_SOURCES).delete(projectId);
  tx.objectStore(STORE_TRANSCRIPTS).delete(projectId);
  tx.objectStore(STORE_ANALYSES).delete(projectId);

  const clipIndex = tx.objectStore(STORE_CLIPS).index("by_project");
  const clipKeys = await txRequest<IDBValidKey[]>(clipIndex.getAllKeys(projectId));
  for (const key of clipKeys) {
    tx.objectStore(STORE_CLIPS).delete(key);
  }
  await waitTx(tx);

  // Revoke any cached object URLs for this project
  for (const [cacheKey, url] of clipObjectUrlCache.entries()) {
    if (cacheKey.startsWith(`${projectId}/`)) {
      URL.revokeObjectURL(url);
      clipObjectUrlCache.delete(cacheKey);
    }
  }
}

export async function getBrowserSourceBlob(projectId: string): Promise<Blob | null> {
  const db = await openDatabase();
  const tx = db.transaction(STORE_SOURCES, "readonly");
  const blob = await txRequest<Blob | undefined>(tx.objectStore(STORE_SOURCES).get(projectId));
  return blob ?? null;
}

export async function saveBrowserTranscript(
  projectId: string,
  transcript: TranscriptDocument,
): Promise<void> {
  const db = await openDatabase();
  const tx = db.transaction(STORE_TRANSCRIPTS, "readwrite");
  tx.objectStore(STORE_TRANSCRIPTS).put(transcript, projectId);
  await waitTx(tx);
}

export async function getBrowserTranscript(projectId: string): Promise<TranscriptDocument | null> {
  const db = await openDatabase();
  const tx = db.transaction(STORE_TRANSCRIPTS, "readonly");
  const doc = await txRequest<TranscriptDocument | undefined>(
    tx.objectStore(STORE_TRANSCRIPTS).get(projectId),
  );
  return doc ?? null;
}

export async function saveBrowserAnalysis(
  projectId: string,
  analysis: StoredAnalysisRecord,
): Promise<void> {
  const db = await openDatabase();
  const tx = db.transaction(STORE_ANALYSES, "readwrite");
  tx.objectStore(STORE_ANALYSES).put(analysis, projectId);
  await waitTx(tx);
}

export async function getBrowserAnalysis(projectId: string): Promise<StoredAnalysisRecord | null> {
  const db = await openDatabase();
  const tx = db.transaction(STORE_ANALYSES, "readonly");
  const rec = await txRequest<StoredAnalysisRecord | undefined>(
    tx.objectStore(STORE_ANALYSES).get(projectId),
  );
  return rec ?? null;
}

export async function saveBrowserClipBlob(
  projectId: string,
  filename: string,
  blob: Blob,
): Promise<string> {
  const version = `${Date.now()}_${blob.size}`;
  const key = `${projectId}/${filename}`;
  const db = await openDatabase();
  const tx = db.transaction(STORE_CLIPS, "readwrite");
  tx.objectStore(STORE_CLIPS).put({
    key,
    project_id: projectId,
    filename,
    blob,
    version,
    updated_at: Date.now(),
  } satisfies StoredClipBlob);
  await waitTx(tx);

  // Invalidate old object URL for this clip so video elements immediately pick up the new render
  for (const [cacheKey, url] of clipObjectUrlCache.entries()) {
    if (cacheKey.startsWith(`${key}@`)) {
      URL.revokeObjectURL(url);
      clipObjectUrlCache.delete(cacheKey);
    }
  }
  return version;
}

export async function getBrowserClipBlob(projectId: string, filename: string): Promise<StoredClipBlob | null> {
  const db = await openDatabase();
  const tx = db.transaction(STORE_CLIPS, "readonly");
  const record = await txRequest<StoredClipBlob | undefined>(
    tx.objectStore(STORE_CLIPS).get(`${projectId}/${filename}`),
  );
  return record ?? null;
}

export async function getBrowserClipObjectUrl(
  projectId: string,
  filename: string,
  version?: string,
): Promise<string> {
  const record = await getBrowserClipBlob(projectId, filename);
  if (!record) {
    throw new Error("Clip file not found in local browser storage.");
  }
  const effectiveVersion = version || record.version;
  const cacheKey = `${projectId}/${filename}@${effectiveVersion}`;
  const existing = clipObjectUrlCache.get(cacheKey);
  if (existing) {
    return existing;
  }
  const url = URL.createObjectURL(record.blob);
  clipObjectUrlCache.set(cacheKey, url);
  return url;
}

export async function listBrowserClipBlobs(projectId: string): Promise<StoredClipBlob[]> {
  const db = await openDatabase();
  const tx = db.transaction(STORE_CLIPS, "readonly");
  const index = tx.objectStore(STORE_CLIPS).index("by_project");
  return txRequest<StoredClipBlob[]>(index.getAll(projectId));
}

export async function replaceProjectClipBlobs(
  projectId: string,
  clips: Array<{ filename: string; blob: Blob }>,
): Promise<Map<string, string>> {
  const db = await openDatabase();
  const tx = db.transaction(STORE_CLIPS, "readwrite");
  const store = tx.objectStore(STORE_CLIPS);
  const index = store.index("by_project");
  const existingKeys = await txRequest<IDBValidKey[]>(index.getAllKeys(projectId));
  const keepKeys = new Set(clips.map((c) => `${projectId}/${c.filename}`));

  for (const key of existingKeys) {
    if (!keepKeys.has(String(key))) {
      store.delete(key);
    }
  }

  const versions = new Map<string, string>();
  const now = Date.now();
  for (const item of clips) {
    const version = `${now}_${item.blob.size}`;
    const key = `${projectId}/${item.filename}`;
    store.put({
      key,
      project_id: projectId,
      filename: item.filename,
      blob: item.blob,
      version,
      updated_at: now,
    } satisfies StoredClipBlob);
    versions.set(item.filename, version);
  }
  await waitTx(tx);

  for (const [cacheKey, url] of clipObjectUrlCache.entries()) {
    if (cacheKey.startsWith(`${projectId}/`)) {
      URL.revokeObjectURL(url);
      clipObjectUrlCache.delete(cacheKey);
    }
  }
  return versions;
}

// ---------------------------------------------------------------------------
// Custom Watermark & AI Developer Mode Config (Local Browser Storage)
// ---------------------------------------------------------------------------

export async function getBrowserWatermarkBlob(): Promise<{
  blob: Blob;
  filename: string;
  updatedAt: number;
} | null> {
  const db = await openDatabase();
  const tx = db.transaction(STORE_META, "readonly");
  const entry = await txRequest<{ blob: Blob; filename: string; updatedAt: number } | undefined>(
    tx.objectStore(STORE_META).get("custom_watermark"),
  );
  return entry ?? null;
}

export async function saveBrowserWatermarkBlob(blob: Blob, filename: string): Promise<number> {
  const updatedAt = Date.now();
  const db = await openDatabase();
  const tx = db.transaction(STORE_META, "readwrite");
  tx.objectStore(STORE_META).put({ blob, filename, updatedAt }, "custom_watermark");
  await waitTx(tx);
  if (watermarkObjectUrl) {
    URL.revokeObjectURL(watermarkObjectUrl);
    watermarkObjectUrl = null;
  }
  return updatedAt;
}

export async function deleteBrowserWatermarkBlob(): Promise<void> {
  const db = await openDatabase();
  const tx = db.transaction(STORE_META, "readwrite");
  tx.objectStore(STORE_META).delete("custom_watermark");
  await waitTx(tx);
  if (watermarkObjectUrl) {
    URL.revokeObjectURL(watermarkObjectUrl);
    watermarkObjectUrl = null;
  }
}

export async function getBrowserWatermarkObjectUrl(): Promise<string | null> {
  const entry = await getBrowserWatermarkBlob();
  if (!entry) return null;
  if (!watermarkObjectUrl) {
    watermarkObjectUrl = URL.createObjectURL(entry.blob);
  }
  return watermarkObjectUrl;
}

export async function getBrowserWatermarkSettings(): Promise<StoredWatermarkSettings> {
  const db = await openDatabase();
  const tx = db.transaction(STORE_META, "readonly");
  const entry = await txRequest<StoredWatermarkSettings | undefined>(
    tx.objectStore(STORE_META).get("watermark_settings"),
  );
  return entry ?? { position: "top_right", opacity: 100 };
}

export async function saveBrowserWatermarkSettings(
  settings: StoredWatermarkSettings,
): Promise<StoredWatermarkSettings> {
  const normalized: StoredWatermarkSettings = {
    position: settings.position || "top_right",
    opacity: Math.max(20, Math.min(100, Math.round(settings.opacity))),
  };
  const db = await openDatabase();
  const tx = db.transaction(STORE_META, "readwrite");
  tx.objectStore(STORE_META).put(normalized, "watermark_settings");
  await waitTx(tx);
  return normalized;
}

const AI_DEV_STORAGE_KEY = "cliprobin.browser.ai_developer_config";

export function getBrowserAIDeveloperConfig(): StoredAIDeveloperConfig {
  try {
    const raw = localStorage.getItem(AI_DEV_STORAGE_KEY);
    if (!raw) return { api_key: "", developer_mode: false };
    const parsed = JSON.parse(raw) as Partial<StoredAIDeveloperConfig>;
    return {
      api_key: typeof parsed.api_key === "string" ? parsed.api_key.trim() : "",
      developer_mode: Boolean(parsed.developer_mode),
    };
  } catch {
    return { api_key: "", developer_mode: false };
  }
}

export function saveBrowserAIDeveloperConfig(next: StoredAIDeveloperConfig): StoredAIDeveloperConfig {
  const cleaned: StoredAIDeveloperConfig = {
    api_key: (next.api_key || "").trim(),
    developer_mode: Boolean(next.developer_mode),
  };
  try {
    localStorage.setItem(AI_DEV_STORAGE_KEY, JSON.stringify(cleaned));
  } catch {
    // ignore quota errors
  }
  return cleaned;
}
