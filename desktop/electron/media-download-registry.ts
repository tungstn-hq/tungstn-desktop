import { downloadKeyClientId } from "./download-key";
import { createHash, randomUUID } from "crypto";
import { app, dialog, shell, type BrowserWindow, type DownloadItem } from "electron";
import fs from "fs";
import path from "path";
import { MEDIA_DOWNLOAD_SCHEME } from "./media-download-constants";
import { downloadFilenameExtension, revealDownloadOnly, sanitizeDownloadFilename } from "./download-filename";
import { nativeI18n } from "./native-i18n";

interface MediaDownloadRecord {
  clientId: string;
  downloadedAt: number;
  filename: string;
  mediaKey: string;
  path: string;
  sha256: string;
  size: number | null;
}

export interface MediaDownloadIntent {
  filename: string;
  mediaKey: string;
  registeredAt: number;
  generation: number;
}

export interface MediaDownloadStatus {
  downloaded: boolean;
  downloadedAt: number | null;
  filename: string | null;
  localUrl: string | null;
  size: number | null;
}

export interface MediaDownloadOpenResult {
  ok: boolean;
  reason?: string;
}

export interface MediaDownloadReadResult {
  data?: string;
  mimeType?: string;
  ok: boolean;
  reason?: string;
}

const mediaDownloadRegistry = new Map<string, MediaDownloadRecord>();
let mediaDownloadRegistryLoaded = false;
let mediaDownloadRegistryLoadPromise: Promise<void> | null = null;
let mediaDownloadRegistrySavePromise: Promise<void> = Promise.resolve();

export function isValidMediaDownloadKey(value: unknown): value is string {
  return downloadKeyClientId(value) !== null;
}

function isValidMediaDownloadSha256(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/i.test(value);
}

function getMediaDownloadRegistryPath(): string {
  return path.join(app.getPath("userData"), "account-storage", "media-downloads.json");
}

function isMediaDownloadRecord(value: unknown): value is MediaDownloadRecord {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Partial<MediaDownloadRecord>;
  return (
    isValidMediaDownloadKey(record.mediaKey) &&
    record.clientId === downloadKeyClientId(record.mediaKey) &&
    typeof record.path === "string" &&
    typeof record.filename === "string" &&
    isValidMediaDownloadSha256(record.sha256) &&
    typeof record.downloadedAt === "number" &&
    (record.size === null || typeof record.size === "number")
  );
}

function normalizeMediaDownloadRecord(
  record: MediaDownloadRecord,
): MediaDownloadRecord {
  return {
    ...record,
    filename: sanitizeDownloadFilename(path.basename(record.path)),
    sha256: record.sha256.toLowerCase(),
  };
}

async function loadMediaDownloadRegistry(): Promise<void> {
  if (mediaDownloadRegistryLoaded) return;
  if (mediaDownloadRegistryLoadPromise) return mediaDownloadRegistryLoadPromise;

  mediaDownloadRegistryLoadPromise = fs.promises
    .readFile(getMediaDownloadRegistryPath(), "utf8")
    .then((raw) => {
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) throw new Error("Invalid download registry");
      for (const item of parsed) {
        if (isMediaDownloadRecord(item)) {
          mediaDownloadRegistry.set(
            item.mediaKey,
            normalizeMediaDownloadRecord(item),
          );
        }
      }
    })
    .catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    })
    .then(() => { mediaDownloadRegistryLoaded = true; })
    .finally(() => {
      mediaDownloadRegistryLoadPromise = null;
    });

  return mediaDownloadRegistryLoadPromise;
}

// Called before IPC installation on cold start, or from the serialized save queue.
export async function pruneAbandonedDownloadWrites(): Promise<void> {
  const directory = path.dirname(getMediaDownloadRegistryPath());
  let names: string[];
  try { names = await fs.promises.readdir(directory); }
  catch (err) { if ((err as NodeJS.ErrnoException).code === "ENOENT") return; throw err; }
  for (const name of names) {
    if (/^media-downloads\.json\.[0-9a-f-]{36}$/.test(name)) await fs.promises.rm(path.join(directory, name), { force: true });
  }
}

function saveMediaDownloadRegistry(): Promise<void> {
  mediaDownloadRegistrySavePromise = mediaDownloadRegistrySavePromise
    .catch(() => undefined)
    .then(async () => {
      const filePath = getMediaDownloadRegistryPath();
      await fs.promises.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
      await pruneAbandonedDownloadWrites();
      const records = [...mediaDownloadRegistry.values()].sort(
        (a, b) => b.downloadedAt - a.downloadedAt,
      );
      const temporary = filePath + "." + randomUUID();
      try {
        const file = await fs.promises.open(temporary, "wx", 0o600);
        try { await file.writeFile(JSON.stringify(records)); await file.sync(); }
        finally { await file.close(); }
        await fs.promises.rename(temporary, filePath);
        if (process.platform !== "win32") {
          const dir = await fs.promises.open(path.dirname(filePath), "r");
          try { await dir.sync(); } finally { await dir.close(); }
        }
      } finally { await fs.promises.rm(temporary, { force: true }); }
    });
  return mediaDownloadRegistrySavePromise;
}

function hashBufferSha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function hashFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

const generations = new Map<string, number>();
export function downloadGeneration(clientId: string): number {
  return generations.get(clientId) ?? 0;
}
export async function clearAccountDownloads(clientId: string): Promise<void> {
  generations.set(clientId, downloadGeneration(clientId) + 1);
  await loadMediaDownloadRegistry();
  for (const [key, record] of mediaDownloadRegistry) if (record.clientId === clientId) mediaDownloadRegistry.delete(key);
  await saveMediaDownloadRegistry();
}

export async function removeRetiredAccountDownloads(hashes: ReadonlySet<string>): Promise<void> {
  await loadMediaDownloadRegistry();
  for (const [key, record] of mediaDownloadRegistry) {
    if (hashes.has(createHash("sha256").update(record.clientId).digest("hex"))) {
      mediaDownloadRegistry.delete(key);
    }
  }
  await saveMediaDownloadRegistry();
}

export function invalidateMediaDownloadRecord(mediaKey: string): void {
  if (!mediaDownloadRegistry.delete(mediaKey)) return;
  void saveMediaDownloadRegistry().catch(() => console.warn("[downloads] Registry cleanup failed"));
}

export async function getExistingMediaDownloadRecord(
  mediaKey: string,
): Promise<MediaDownloadRecord | null> {
  await loadMediaDownloadRegistry();
  const record = mediaDownloadRegistry.get(mediaKey);
  if (!record) return null;

  try {
    if (!isValidMediaDownloadSha256(record.sha256)) {
      throw new Error("Downloaded media hash is missing");
    }
    const stats = await fs.promises.stat(record.path);
    if (!stats.isFile()) throw new Error("Downloaded path is not a file");
    if (record.size != null && record.size !== stats.size) {
      throw new Error("Downloaded media size changed");
    }
    const actualSha256 = await hashFileSha256(record.path);
    if (actualSha256 !== record.sha256.toLowerCase()) {
      throw new Error("Downloaded media hash changed");
    }
    return mediaDownloadRegistry.get(mediaKey) === record ? record : null;
  } catch {
    invalidateMediaDownloadRecord(mediaKey);
    return null;
  }
}

async function readExistingMediaDownload(
  mediaKey: string,
): Promise<{ bytes: Buffer; record: MediaDownloadRecord } | null> {
  await loadMediaDownloadRegistry();
  const record = mediaDownloadRegistry.get(mediaKey);
  if (!record) return null;

  try {
    if (!isValidMediaDownloadSha256(record.sha256)) {
      throw new Error("Downloaded media hash is missing");
    }
    const stats = await fs.promises.stat(record.path);
    if (!stats.isFile()) throw new Error("Downloaded path is not a file");
    if (record.size != null && record.size !== stats.size) {
      throw new Error("Downloaded media size changed");
    }

    const bytes = await fs.promises.readFile(record.path);
    if (record.size != null && record.size !== bytes.byteLength) {
      throw new Error("Downloaded media size changed");
    }
    if (hashBufferSha256(bytes) !== record.sha256.toLowerCase()) {
      throw new Error("Downloaded media hash changed");
    }
    return mediaDownloadRegistry.get(mediaKey) === record ? { bytes, record } : null;
  } catch {
    invalidateMediaDownloadRecord(mediaKey);
    return null;
  }
}

export async function getMediaDownloadStatus(
  mediaKey: string,
): Promise<MediaDownloadStatus> {
  const record = await getExistingMediaDownloadRecord(mediaKey);
  if (!record) {
    return {
      downloaded: false,
      downloadedAt: null,
      filename: null,
      localUrl: null,
      size: null,
    };
  }
  return {
    downloaded: true,
    downloadedAt: record.downloadedAt,
    filename: record.filename,
    localUrl: mediaDownloadPreviewUrl(record),
    size: record.size,
  };
}

function mediaDownloadPreviewUrl(record: MediaDownloadRecord): string {
  return `${MEDIA_DOWNLOAD_SCHEME}://local/${encodeURIComponent(record.mediaKey)}/${encodeURIComponent(record.filename)}`;
}

export function mediaDownloadContentType(filename: string): string {
  switch (path.extname(filename).toLowerCase()) {
    case ".aac":
      return "audio/aac";
    case ".apng":
      return "image/apng";
    case ".avif":
      return "image/avif";
    case ".bmp":
      return "image/bmp";
    case ".flac":
      return "audio/flac";
    case ".gif":
      return "image/gif";
    case ".jpeg":
    case ".jpg":
      return "image/jpeg";
    case ".m4a":
      return "audio/mp4";
    case ".m4v":
      return "video/mp4";
    case ".mp3":
      return "audio/mpeg";
    case ".mp4":
      return "video/mp4";
    case ".oga":
    case ".ogg":
    case ".opus":
      return "audio/ogg";
    case ".ogv":
      return "video/ogg";
    case ".png":
      return "image/png";
    case ".svg":
    case ".svgz":
      return "image/svg+xml";
    case ".tif":
    case ".tiff":
      return "image/tiff";
    case ".wav":
      return "audio/wav";
    case ".weba":
      return "audio/webm";
    case ".webm":
      return "video/webm";
    case ".webp":
      return "image/webp";
    default:
      return "application/octet-stream";
  }
}

export async function rememberCompletedMediaDownload(
  intent: MediaDownloadIntent,
  item: DownloadItem,
): Promise<MediaDownloadRecord | null> {
  const clientId = downloadKeyClientId(intent.mediaKey);
  if (!clientId || intent.generation !== downloadGeneration(clientId)) return null;
  const savePath = item.getSavePath();
  if (!savePath) return null;

  const stats = await fs.promises.stat(savePath);
  if (!stats.isFile()) return null;

  await loadMediaDownloadRegistry();
  const record: MediaDownloadRecord = {
    clientId,
    downloadedAt: Date.now(),
    filename: sanitizeDownloadFilename(path.basename(savePath) || intent.filename),
    mediaKey: intent.mediaKey,
    path: savePath,
    sha256: await hashFileSha256(savePath),
    size: stats.size,
  };
  if (intent.generation !== downloadGeneration(clientId)) return null;
  mediaDownloadRegistry.set(intent.mediaKey, record);
  await saveMediaDownloadRegistry();
  return record;
}

export async function openMediaDownload(
  mediaKey: string,
  mode: "open" | "show",
  parent?: BrowserWindow | null,
): Promise<MediaDownloadOpenResult> {
  const record = await getExistingMediaDownloadRecord(mediaKey);
  if (!record) return { ok: false, reason: "missing" };

  const filename = sanitizeDownloadFilename(path.basename(record.path));
  if (mode === "show" || revealDownloadOnly(path.basename(record.path))) {
    shell.showItemInFolder(record.path);
    return { ok: true };
  }

  if (!parent || parent.isDestroyed()) return { ok: false, reason: "cancelled" };
  const t = nativeI18n.t.bind(nativeI18n);
  const { response } = await dialog.showMessageBox(parent, {
    type: "question",
    message: t("downloads.confirmOpen", { defaultValue: "Open this download in another application?" }),
    detail: `${filename}\n${downloadFilenameExtension(filename)}`,
    buttons: [t("common.actions.cancel", { defaultValue: "Cancel" }), t("common.actions.open", { defaultValue: "Open" })],
    cancelId: 0,
    defaultId: 0,
    noLink: true,
  });
  if (response !== 1) return { ok: false, reason: "cancelled" };
  // A native dialog can stay open while the account signs out or the file changes.
  if (await getExistingMediaDownloadRecord(mediaKey) !== record) return { ok: false, reason: "missing" };
  const error = await shell.openPath(record.path);
  return error ? { ok: false, reason: error } : { ok: true };
}

export async function readMediaDownload(
  mediaKey: string,
): Promise<MediaDownloadReadResult> {
  const download = await readExistingMediaDownload(mediaKey);
  if (!download) return { ok: false, reason: "missing" };

  return {
    data: download.bytes.toString("base64"),
    mimeType: mediaDownloadContentType(download.record.filename),
    ok: true,
  };
}
