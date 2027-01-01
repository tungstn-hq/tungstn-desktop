import crypto, { randomUUID } from "crypto";
import { app, dialog, shell, type BrowserWindow } from "electron";
import fs from "fs";
import path from "path";
import { downloadKeyClientId } from "./download-key";
import { MEDIA_DOWNLOAD_SCHEME } from "./media-download-constants";
import {
  downloadFilenameExtension,
  revealDownloadOnly,
  sanitizeDownloadFilename,
} from "./download-filename";
import { nativeI18n } from "./native-i18n";

export const MAX_VERIFIED_FINGERPRINTS = 512;
// Clipboard image copy uses media-download-copy-image in main; media-download-read
// now serves only text previews (<= 1 MiB) and tracker audio modules via structured-clone Uint8Array.
export const MAX_READ_MEDIA_DOWNLOAD_BYTES = 16 * 1024 * 1024;
const HASH_CHUNK_BYTES = 64 * 1024;
const MAX_RESUMABLE_META_BYTES = 16 * 1024;
const RESUME_KEY_RE = /^[a-f0-9]{64}$/;
const ABANDONED_RESUMABLE_TMP_RE = /^resumable-downloads\.json\.[0-9a-f-]{36}$/;
const RESUMABLE_META_FILENAME_RE = /^tungstn-res-([a-f0-9]{64})\.meta\.json$/;
const PRIVATE_PERMISSION_MARKERS = new Set([
  ".private-permissions-v1",
  ".private-permissions-v2",
]);

export interface ResumableDownloadIndexEntry {
  clientId: string;
  mediaKey: string;
  filename: string;
}

export interface MediaDownloadRecord {
  clientId: string;
  downloadedAt: number;
  filename: string;
  mediaKey: string;
  path: string;
  sha256: string;
  size: number | null;
}

export interface VerifiedFingerprint {
  path: string;
  sha256: string;
  size: bigint;
  dev: bigint;
  ino: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}

export interface CompletedMediaDownloadInput {
  clientId: string;
  mediaKey: string;
  filePath: string;
  filename: string;
  sha256: string;
  size: number;
  generation: number;
}

export interface VerifiedOpenedMediaDownload {
  handle: fs.promises.FileHandle;
  record: MediaDownloadRecord;
  stats: fs.BigIntStats;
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
  bytes?: Uint8Array<ArrayBuffer>;
  mimeType?: string;
  ok: boolean;
  reason?: string;
}

const mediaDownloadRegistry = new Map<string, MediaDownloadRecord>();
const verifiedFingerprints = new Map<string, VerifiedFingerprint>();
const inflightVerifications = new Map<string, Promise<VerifiedFingerprint | null>>();
let mediaDownloadRegistryLoaded = false;
let mediaDownloadRegistryLoadPromise: Promise<void> | null = null;
let mediaDownloadRegistrySavePromise: Promise<void> = Promise.resolve();

const resumableDownloadIndex = new Map<string, ResumableDownloadIndexEntry>();
let resumableDownloadIndexLoaded = false;
let resumableDownloadIndexLoadedPath: string | null = null;
let resumableDownloadIndexDirtyOnLoad = false;
let resumableDownloadIndexQueue: Promise<unknown> = Promise.resolve();

export function hashDownloadAccountOwner(clientId: string): string {
  return crypto.createHash("sha256").update(clientId).digest("hex");
}

export function mediaDownloadResumeKey(mediaKey: string): string {
  return crypto.createHash("sha256").update(mediaKey, "utf8").digest("hex");
}

export function isValidMediaDownloadKey(value: unknown): value is string {
  return downloadKeyClientId(value) !== null;
}

export function isValidSha256MediaDownloadKey(value: unknown): value is string {
  if (typeof value !== "string" || downloadKeyClientId(value) === null) return false;
  const split = value.lastIndexOf("~");
  return split >= 1 && /^sha256:[a-f0-9]{64}$/.test(value.slice(split + 1));
}

export function isValidMediaDownloadSha256(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/i.test(value);
}

function getMediaDownloadRegistryPath(): string {
  return path.join(app.getPath("userData"), "account-storage", "media-downloads.json");
}

function getResumableDownloadIndexPath(): string {
  return path.join(app.getPath("userData"), "account-storage", "resumable-downloads.json");
}

function getDownloadStagingDir(): string {
  return path.join(app.getPath("userData"), "download-staging");
}

function isMediaDownloadRecord(value: unknown): value is MediaDownloadRecord {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Partial<MediaDownloadRecord>;
  return (
    isValidMediaDownloadKey(record.mediaKey)
    && record.clientId === downloadKeyClientId(record.mediaKey)
    && typeof record.path === "string"
    && typeof record.filename === "string"
    && isValidMediaDownloadSha256(record.sha256)
    && typeof record.downloadedAt === "number"
    && (record.size === null || typeof record.size === "number")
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

function getCachedFingerprint(mediaKey: string): VerifiedFingerprint | null {
  const cached = verifiedFingerprints.get(mediaKey);
  if (!cached) return null;
  verifiedFingerprints.delete(mediaKey);
  verifiedFingerprints.set(mediaKey, cached);
  return cached;
}

function setCachedFingerprint(mediaKey: string, fingerprint: VerifiedFingerprint): void {
  if (fingerprint.ino === 0n) return;
  verifiedFingerprints.delete(mediaKey);
  if (verifiedFingerprints.size >= MAX_VERIFIED_FINGERPRINTS) {
    const oldestKey = verifiedFingerprints.keys().next().value;
    if (oldestKey !== undefined) {
      verifiedFingerprints.delete(oldestKey);
    }
  }
  verifiedFingerprints.set(mediaKey, fingerprint);
}

function matchesFingerprint(
  fingerprint: VerifiedFingerprint,
  record: MediaDownloadRecord,
  stats: fs.BigIntStats,
): boolean {
  if (stats.ino === 0n || fingerprint.ino === 0n) return false;
  return (
    fingerprint.path === record.path
    && fingerprint.sha256 === record.sha256.toLowerCase()
    && fingerprint.size === stats.size
    && fingerprint.dev === stats.dev
    && fingerprint.ino === stats.ino
    && fingerprint.mtimeNs === stats.mtimeNs
    && fingerprint.ctimeNs === stats.ctimeNs
  );
}

export function clearVerifiedMediaDownloadCache(): void {
  verifiedFingerprints.clear();
  inflightVerifications.clear();
}

export function getVerifiedFingerprintCacheSize(): number {
  return verifiedFingerprints.size;
}

export function warmVerifiedMediaDownloadFingerprint(
  mediaKey: string,
  record: MediaDownloadRecord,
  stats: fs.BigIntStats,
): void {
  if (
    stats.ino === 0n
    || !stats.isFile()
    || stats.isSymbolicLink()
    || mediaDownloadRegistry.get(mediaKey) !== record
    || !isValidMediaDownloadSha256(record.sha256)
    || stats.size > BigInt(Number.MAX_SAFE_INTEGER)
    || (record.size !== null && BigInt(record.size) !== stats.size)
  ) {
    return;
  }
  setCachedFingerprint(mediaKey, {
    path: record.path,
    sha256: record.sha256.toLowerCase(),
    size: stats.size,
    dev: stats.dev,
    ino: stats.ino,
    mtimeNs: stats.mtimeNs,
    ctimeNs: stats.ctimeNs,
  });
}

export function getVerifiedCachedMediaDownloadForDrag(
  mediaKey: string,
): MediaDownloadRecord | null {
  if (!isValidMediaDownloadKey(mediaKey)) return null;
  const record = mediaDownloadRegistry.get(mediaKey);
  if (!record) return null;
  if (!isValidMediaDownloadSha256(record.sha256)) {
    invalidateMediaDownloadRecord(mediaKey);
    return null;
  }
  const cached = getCachedFingerprint(mediaKey);
  if (!cached || cached.ino === 0n) {
    return null;
  }
  let lstats: fs.BigIntStats;
  try {
    lstats = fs.lstatSync(record.path, { bigint: true });
  } catch {
    invalidateMediaDownloadRecord(mediaKey);
    return null;
  }
  if (
    lstats.isSymbolicLink()
    || !lstats.isFile()
    || lstats.size > BigInt(Number.MAX_SAFE_INTEGER)
    || (record.size !== null && BigInt(record.size) !== lstats.size)
    || !matchesFingerprint(cached, record, lstats)
  ) {
    invalidateMediaDownloadRecord(mediaKey);
    return null;
  }
  return record;
}

export async function openRegularFileReadOnly(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): Promise<{ handle: fs.promises.FileHandle; stats: fs.BigIntStats }> {
  const openFlags =
    fs.constants.O_RDONLY
    | (fs.constants.O_NOFOLLOW ?? 0)
    | (fs.constants.O_NONBLOCK ?? 0);

  if (platform === "win32") {
    const lstats = await fs.promises.lstat(filePath, { bigint: true });
    if (lstats.isSymbolicLink() || !lstats.isFile()) {
      throw new Error("Path is not a regular file");
    }
    const handle = await fs.promises.open(filePath, openFlags);
    try {
      const stats = await handle.stat({ bigint: true });
      if (
        !stats.isFile()
        || stats.dev !== lstats.dev
        || stats.ino !== lstats.ino
        || stats.size !== lstats.size
      ) {
        throw new Error("File identity changed during open");
      }
      return { handle, stats };
    } catch (error) {
      await handle.close().catch(() => {});
      throw error;
    }
  }

  const handle = await fs.promises.open(filePath, openFlags);
  try {
    const stats = await handle.stat({ bigint: true });
    if (!stats.isFile()) {
      throw new Error("Path is not a regular file");
    }
    return { handle, stats };
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
}

export async function hashFileHandleSha256(
  handle: fs.promises.FileHandle,
): Promise<{ sha256: string; bytesReadTotal: bigint }> {
  const hash = crypto.createHash("sha256");
  const buffer = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
  let position = 0;
  let bytesReadTotal = 0n;
  for (;;) {
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
    if (bytesRead <= 0) break;
    hash.update(buffer.subarray(0, bytesRead));
    position += bytesRead;
    bytesReadTotal += BigInt(bytesRead);
  }
  return { sha256: hash.digest("hex"), bytesReadTotal };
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
    .then(() => {
      mediaDownloadRegistryLoaded = true;
    })
    .finally(() => {
      mediaDownloadRegistryLoadPromise = null;
    });

  return mediaDownloadRegistryLoadPromise;
}

// Called before IPC installation on cold start, or from the serialized save queue.
export async function pruneAbandonedDownloadWrites(): Promise<void> {
  const directory = path.dirname(getMediaDownloadRegistryPath());
  let names: string[];
  try {
    names = await fs.promises.readdir(directory);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  for (const name of names) {
    if (/^media-downloads\.json\.[0-9a-f-]{36}$/.test(name)) {
      await fs.promises.rm(path.join(directory, name), { force: true });
    }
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
        try {
          await file.writeFile(JSON.stringify(records));
          await file.sync();
        } finally {
          await file.close();
        }
        await fs.promises.rename(temporary, filePath);
        if (process.platform !== "win32") {
          const dir = await fs.promises.open(path.dirname(filePath), "r");
          try {
            await dir.sync();
          } finally {
            await dir.close();
          }
        }
      } finally {
        await fs.promises.rm(temporary, { force: true });
      }
    });
  return mediaDownloadRegistrySavePromise;
}

const generations = new Map<string, number>();

export function downloadGeneration(clientId: string): number {
  return generations.get(clientId) ?? 0;
}

export async function clearAccountDownloads(clientId: string): Promise<void> {
  generations.set(clientId, downloadGeneration(clientId) + 1);
  for (const key of verifiedFingerprints.keys()) {
    if (downloadKeyClientId(key) === clientId) {
      verifiedFingerprints.delete(key);
    }
  }
  for (const key of inflightVerifications.keys()) {
    if (downloadKeyClientId(key) === clientId) {
      inflightVerifications.delete(key);
    }
  }
  await loadMediaDownloadRegistry();
  for (const [key, record] of mediaDownloadRegistry) {
    if (record.clientId === clientId) {
      mediaDownloadRegistry.delete(key);
      verifiedFingerprints.delete(key);
      inflightVerifications.delete(key);
    }
  }
  await saveMediaDownloadRegistry();
}

export function clearResumableDownloadIndexCache(): void {
  resumableDownloadIndex.clear();
  resumableDownloadIndexLoaded = false;
  resumableDownloadIndexLoadedPath = null;
  resumableDownloadIndexDirtyOnLoad = false;
}

export async function pruneAbandonedResumableDownloadWrites(): Promise<void> {
  const directory = path.dirname(getResumableDownloadIndexPath());
  let names: string[];
  try {
    names = await fs.promises.readdir(directory);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  for (const name of names) {
    if (ABANDONED_RESUMABLE_TMP_RE.test(name)) {
      await fs.promises.rm(path.join(directory, name), { force: true });
    }
  }
}

async function ensureResumableDownloadIndexLoaded(): Promise<void> {
  const filePath = getResumableDownloadIndexPath();
  if (resumableDownloadIndexLoaded && resumableDownloadIndexLoadedPath === filePath) {
    return;
  }
  resumableDownloadIndex.clear();
  resumableDownloadIndexDirtyOnLoad = false;
  try {
    const raw = await fs.promises.readFile(filePath, "utf8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      resumableDownloadIndexDirtyOnLoad = true;
      console.warn("[downloads] Resumable index unreadable; starting fresh");
      resumableDownloadIndexLoaded = true;
      resumableDownloadIndexLoadedPath = filePath;
      return;
    }
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      for (const [resumeKey, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (!RESUME_KEY_RE.test(resumeKey) || typeof value !== "object" || value === null) {
          resumableDownloadIndexDirtyOnLoad = true;
          continue;
        }
        const entry = value as Partial<ResumableDownloadIndexEntry>;
        if (
          typeof entry.clientId !== "string"
          || !isValidMediaDownloadKey(entry.mediaKey)
          || !isValidSha256MediaDownloadKey(entry.mediaKey)
          || downloadKeyClientId(entry.mediaKey) !== entry.clientId
          || mediaDownloadResumeKey(entry.mediaKey) !== resumeKey
          || typeof entry.filename !== "string"
        ) {
          resumableDownloadIndexDirtyOnLoad = true;
          continue;
        }
        resumableDownloadIndex.set(resumeKey, {
          clientId: entry.clientId,
          filename: sanitizeDownloadFilename(entry.filename),
          mediaKey: entry.mediaKey,
        });
      }
    } else {
      resumableDownloadIndexDirtyOnLoad = true;
      console.warn("[downloads] Resumable index unreadable; starting fresh");
    }
    resumableDownloadIndexLoaded = true;
    resumableDownloadIndexLoadedPath = filePath;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      resumableDownloadIndexLoaded = true;
      resumableDownloadIndexLoadedPath = filePath;
      return;
    }
    throw error;
  }
}

async function writeResumableDownloadIndexToDisk(): Promise<void> {
  const filePath = getResumableDownloadIndexPath();
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  await pruneAbandonedResumableDownloadWrites();
  const serialized: Record<string, ResumableDownloadIndexEntry> = {};
  for (const [resumeKey, entry] of resumableDownloadIndex) {
    serialized[resumeKey] = {
      clientId: entry.clientId,
      filename: sanitizeDownloadFilename(entry.filename),
      mediaKey: entry.mediaKey,
    };
  }
  const temporary = filePath + "." + randomUUID();
  try {
    const file = await fs.promises.open(temporary, "wx", 0o600);
    try {
      await file.writeFile(JSON.stringify(serialized));
      await file.sync();
    } finally {
      await file.close();
    }
    await fs.promises.rename(temporary, filePath);
    if (process.platform !== "win32") {
      const dir = await fs.promises.open(path.dirname(filePath), "r");
      try {
        await dir.sync();
      } finally {
        await dir.close();
      }
    }
    resumableDownloadIndexDirtyOnLoad = false;
  } finally {
    await fs.promises.rm(temporary, { force: true });
  }
}

function enqueueResumableDownloadIndexOp<T>(op: () => Promise<T>): Promise<T> {
  const run = resumableDownloadIndexQueue
    .catch(() => undefined)
    .then(async () => {
      await ensureResumableDownloadIndexLoaded();
      return op();
    });
  resumableDownloadIndexQueue = run.catch(() => undefined);
  return run;
}

export function hasResumableDownloadEntry(resumeKey: string): Promise<boolean> {
  return enqueueResumableDownloadIndexOp(async () => resumableDownloadIndex.has(resumeKey));
}

export function recordResumableDownloadEntry(
  resumeKey: string,
  entry: ResumableDownloadIndexEntry,
): Promise<boolean> {
  return enqueueResumableDownloadIndexOp(async () => {
    const existed = resumableDownloadIndex.has(resumeKey);
    resumableDownloadIndex.set(resumeKey, {
      clientId: entry.clientId,
      filename: sanitizeDownloadFilename(entry.filename),
      mediaKey: entry.mediaKey,
    });
    await writeResumableDownloadIndexToDisk();
    return existed;
  });
}

export function removeResumableDownloadEntry(resumeKey: string): Promise<void> {
  return enqueueResumableDownloadIndexOp(async () => {
    if (!resumableDownloadIndex.delete(resumeKey)) return;
    await writeResumableDownloadIndexToDisk();
  });
}

export function removeAccountResumableDownloadEntries(clientId: string): Promise<void> {
  return enqueueResumableDownloadIndexOp(async () => {
    let changed = false;
    for (const [resumeKey, entry] of resumableDownloadIndex) {
      if (entry.clientId === clientId) {
        resumableDownloadIndex.delete(resumeKey);
        changed = true;
      }
    }
    if (changed || resumableDownloadIndexDirtyOnLoad) {
      await writeResumableDownloadIndexToDisk();
    }
  });
}

export function removeRetiredAccountResumableDownloadEntries(
  hashes: ReadonlySet<string>,
): Promise<void> {
  return enqueueResumableDownloadIndexOp(async () => {
    let changed = false;
    for (const [resumeKey, entry] of resumableDownloadIndex) {
      if (hashes.has(hashDownloadAccountOwner(entry.clientId))) {
        resumableDownloadIndex.delete(resumeKey);
        changed = true;
      }
    }
    if (changed || resumableDownloadIndexDirtyOnLoad) {
      await writeResumableDownloadIndexToDisk();
    }
  });
}

export function reconcileAccountResumableDownloadEntries<T>(options: {
  clientId: string;
  getActiveResumeKeys: () => ReadonlySet<string>;
  returnedResumeKeys: ReadonlySet<string>;
  shouldAbort?: () => boolean;
  mapEntries: (entries: ReadonlyMap<string, ResumableDownloadIndexEntry>) => T;
}): Promise<T | null> {
  return enqueueResumableDownloadIndexOp(async () => {
    if (options.shouldAbort?.()) {
      return null;
    }
    const activeResumeKeys = options.getActiveResumeKeys();
    let indexChanged = false;
    for (const [resumeKey, entry] of [...resumableDownloadIndex.entries()]) {
      if (
        entry.clientId === options.clientId
        && !options.returnedResumeKeys.has(resumeKey)
        && !activeResumeKeys.has(resumeKey)
      ) {
        resumableDownloadIndex.delete(resumeKey);
        indexChanged = true;
      }
    }
    if (indexChanged) {
      await writeResumableDownloadIndexToDisk();
    }
    if (options.shouldAbort?.()) {
      return null;
    }
    return options.mapEntries(resumableDownloadIndex);
  });
}

async function unlinkRegularFileIfExists(filePath: string): Promise<boolean> {
  let stats: fs.BigIntStats;
  try {
    stats = await fs.promises.lstat(filePath, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  if (stats.isSymbolicLink() || !stats.isFile()) {
    return false;
  }
  try {
    await fs.promises.unlink(filePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export async function purgeStagingDownloadPartialsByClientHashes(
  stagingDir: string,
  hashes: ReadonlySet<string>,
  options?: { platform?: NodeJS.Platform },
): Promise<number> {
  if (hashes.size === 0) return 0;

  let rootStats: fs.BigIntStats;
  try {
    rootStats = await fs.promises.lstat(stagingDir, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
  if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
    throw new Error("Invalid download staging directory");
  }

  const platform = options?.platform ?? process.platform;
  const names = await fs.promises.readdir(stagingDir);
  let removedCount = 0;

  for (const name of names) {
    if (PRIVATE_PERMISSION_MARKERS.has(name)) continue;
    const match = RESUMABLE_META_FILENAME_RE.exec(name);
    if (!match) continue;
    const resumeKey = match[1]!;
    const metaPath = path.join(stagingDir, name);

    let metaLstat: fs.BigIntStats;
    try {
      metaLstat = await fs.promises.lstat(metaPath, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (
      metaLstat.isSymbolicLink()
      || !metaLstat.isFile()
      || metaLstat.size > BigInt(MAX_RESUMABLE_META_BYTES)
    ) {
      continue;
    }

    let opened: { handle: fs.promises.FileHandle; stats: fs.BigIntStats };
    try {
      opened = await openRegularFileReadOnly(metaPath, platform);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (
        code === "ENOENT"
        || code === "ELOOP"
        || code === "ENOTDIR"
        || code === "EISDIR"
        || (error instanceof Error
          && (error.message === "Path is not a regular file"
            || error.message === "File identity changed during open"))
      ) {
        continue;
      }
      throw error;
    }

    let rawMeta: string | null = null;
    try {
      if (!opened.stats.isFile() || opened.stats.size > BigInt(MAX_RESUMABLE_META_BYTES)) {
        continue;
      }
      const maxRead = MAX_RESUMABLE_META_BYTES + 1;
      const buffer = Buffer.allocUnsafe(maxRead);
      let totalRead = 0;
      while (totalRead < maxRead) {
        const { bytesRead } = await opened.handle.read(
          buffer,
          totalRead,
          maxRead - totalRead,
          totalRead,
        );
        if (bytesRead <= 0) break;
        totalRead += bytesRead;
      }
      if (totalRead <= MAX_RESUMABLE_META_BYTES) {
        rawMeta = buffer.subarray(0, totalRead).toString("utf8");
      }
    } finally {
      await opened.handle.close().catch(() => {});
    }

    if (rawMeta === null) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawMeta);
    } catch {
      continue;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      continue;
    }
    const clientId = (parsed as Record<string, unknown>).clientId;
    if (typeof clientId !== "string" || clientId.length === 0) {
      continue;
    }
    if (!hashes.has(hashDownloadAccountOwner(clientId))) {
      continue;
    }

    // Unlink decrypted .part BEFORE .meta.json so a crash or error mid-purge
    // leaves .meta.json behind to identify and retry deleting .part on the next pass.
    const partPath = path.join(stagingDir, `tungstn-res-${resumeKey}.part`);
    const removedPart = await unlinkRegularFileIfExists(partPath);
    const removedMeta = await unlinkRegularFileIfExists(metaPath);
    if (removedPart || removedMeta) {
      removedCount += 1;
    }
  }

  if (removedCount > 0 && platform !== "win32") {
    const dir = await fs.promises.open(stagingDir, "r");
    try {
      await dir.sync();
    } finally {
      await dir.close();
    }
  }

  return removedCount;
}

export async function removeRetiredAccountDownloads(
  hashes: ReadonlySet<string>,
  options?: { platform?: NodeJS.Platform; stagingDir?: string },
): Promise<void> {
  await loadMediaDownloadRegistry();
  const retiredClientIds = new Set<string>();

  for (const [key, record] of mediaDownloadRegistry) {
    if (hashes.has(hashDownloadAccountOwner(record.clientId))) {
      mediaDownloadRegistry.delete(key);
      verifiedFingerprints.delete(key);
      inflightVerifications.delete(key);
      retiredClientIds.add(record.clientId);
    }
  }
  for (const key of verifiedFingerprints.keys()) {
    const clientId = downloadKeyClientId(key);
    if (clientId && hashes.has(hashDownloadAccountOwner(clientId))) {
      verifiedFingerprints.delete(key);
      inflightVerifications.delete(key);
      retiredClientIds.add(clientId);
    }
  }
  for (const clientId of generations.keys()) {
    if (hashes.has(hashDownloadAccountOwner(clientId))) {
      retiredClientIds.add(clientId);
    }
  }
  for (const clientId of retiredClientIds) {
    generations.set(clientId, downloadGeneration(clientId) + 1);
  }
  await saveMediaDownloadRegistry();
  await removeRetiredAccountResumableDownloadEntries(hashes);
  const stagingDir = options?.stagingDir ?? getDownloadStagingDir();
  await purgeStagingDownloadPartialsByClientHashes(stagingDir, hashes, {
    platform: options?.platform,
  });
}

export function invalidateMediaDownloadRecord(mediaKey: string): void {
  verifiedFingerprints.delete(mediaKey);
  inflightVerifications.delete(mediaKey);
  if (!mediaDownloadRegistry.delete(mediaKey)) return;
  void saveMediaDownloadRegistry().catch(() => console.warn("[downloads] Registry cleanup failed"));
}

async function verifyOpenedHandle(
  mediaKey: string,
  record: MediaDownloadRecord,
  handle: fs.promises.FileHandle,
  stats: fs.BigIntStats,
): Promise<VerifiedFingerprint | null> {
  const expectedSha256 = record.sha256.toLowerCase();
  const { sha256, bytesReadTotal } = await hashFileHandleSha256(handle);
  if (bytesReadTotal !== stats.size || sha256 !== expectedSha256) {
    return null;
  }
  const postStats = await handle.stat({ bigint: true });
  if (
    !postStats.isFile()
    || postStats.size !== stats.size
    || postStats.dev !== stats.dev
    || postStats.ino !== stats.ino
    || postStats.mtimeNs !== stats.mtimeNs
    || postStats.ctimeNs !== stats.ctimeNs
  ) {
    return null;
  }
  const fingerprint: VerifiedFingerprint = {
    path: record.path,
    sha256,
    size: postStats.size,
    dev: postStats.dev,
    ino: postStats.ino,
    mtimeNs: postStats.mtimeNs,
    ctimeNs: postStats.ctimeNs,
  };
  if (postStats.ino !== 0n && mediaDownloadRegistry.get(mediaKey) === record) {
    setCachedFingerprint(mediaKey, fingerprint);
  }
  return fingerprint;
}

export async function openVerifiedMediaDownload(
  mediaKey: string,
  options?: { platform?: NodeJS.Platform },
): Promise<VerifiedOpenedMediaDownload | null> {
  await loadMediaDownloadRegistry();
  const record = mediaDownloadRegistry.get(mediaKey);
  if (!record) return null;

  if (!isValidMediaDownloadSha256(record.sha256)) {
    invalidateMediaDownloadRecord(mediaKey);
    return null;
  }

  let opened: { handle: fs.promises.FileHandle; stats: fs.BigIntStats };
  try {
    opened = await openRegularFileReadOnly(record.path, options?.platform);
  } catch {
    invalidateMediaDownloadRecord(mediaKey);
    return null;
  }

  const { handle, stats } = opened;
  try {
    if (
      stats.size > BigInt(Number.MAX_SAFE_INTEGER)
      || (record.size !== null && BigInt(record.size) !== stats.size)
    ) {
      throw new Error("Downloaded media size changed");
    }

    if (stats.ino !== 0n) {
      const cached = getCachedFingerprint(mediaKey);
      if (cached && matchesFingerprint(cached, record, stats)) {
        if (mediaDownloadRegistry.get(mediaKey) !== record) {
          await handle.close().catch(() => {});
          return null;
        }
        return { handle, record, stats };
      }

      const inflight = inflightVerifications.get(mediaKey);
      if (inflight) {
        const resolved = await inflight;
        if (resolved && matchesFingerprint(resolved, record, stats)) {
          if (mediaDownloadRegistry.get(mediaKey) !== record) {
            await handle.close().catch(() => {});
            return null;
          }
          return { handle, record, stats };
        }
        if (mediaDownloadRegistry.get(mediaKey) !== record) {
          await handle.close().catch(() => {});
          return null;
        }
      }
    }

    const shouldTrackInflight = stats.ino !== 0n && !inflightVerifications.has(mediaKey);
    const verifyPromise = verifyOpenedHandle(mediaKey, record, handle, stats).catch(() => null);
    if (shouldTrackInflight) {
      inflightVerifications.set(mediaKey, verifyPromise);
    }

    let verified: VerifiedFingerprint | null;
    try {
      verified = await verifyPromise;
    } finally {
      if (shouldTrackInflight && inflightVerifications.get(mediaKey) === verifyPromise) {
        inflightVerifications.delete(mediaKey);
      }
    }

    if (!verified) {
      throw new Error("Downloaded media hash changed");
    }
    if (mediaDownloadRegistry.get(mediaKey) !== record) {
      await handle.close().catch(() => {});
      return null;
    }
    return { handle, record, stats };
  } catch {
    invalidateMediaDownloadRecord(mediaKey);
    await handle.close().catch(() => {});
    return null;
  }
}

export async function getExistingMediaDownloadRecord(
  mediaKey: string,
): Promise<MediaDownloadRecord | null> {
  const verified = await openVerifiedMediaDownload(mediaKey);
  if (!verified) return null;
  await verified.handle.close().catch(() => {});
  return verified.record;
}

function emptyMediaDownloadStatus(): MediaDownloadStatus {
  return {
    downloaded: false,
    downloadedAt: null,
    filename: null,
    localUrl: null,
    size: null,
  };
}

function mediaDownloadStatusFromRecord(record: MediaDownloadRecord): MediaDownloadStatus {
  return {
    downloaded: true,
    downloadedAt: record.downloadedAt,
    filename: record.filename,
    localUrl: mediaDownloadPreviewUrl(record),
    size: record.size,
  };
}

export async function getMediaDownloadStatus(
  mediaKey: string,
  legacyMediaKey?: string | null,
): Promise<MediaDownloadStatus> {
  if (!isValidMediaDownloadKey(mediaKey)) {
    return emptyMediaDownloadStatus();
  }

  const direct = await openVerifiedMediaDownload(mediaKey);
  if (direct) {
    await direct.handle.close().catch(() => {});
    return mediaDownloadStatusFromRecord(direct.record);
  }

  if (
    typeof legacyMediaKey !== "string"
    || legacyMediaKey.length === 0
    || legacyMediaKey === mediaKey
    || !isValidMediaDownloadKey(legacyMediaKey)
  ) {
    return emptyMediaDownloadStatus();
  }

  const clientId = downloadKeyClientId(mediaKey);
  if (!clientId || downloadKeyClientId(legacyMediaKey) !== clientId) {
    return emptyMediaDownloadStatus();
  }

  const generation = downloadGeneration(clientId);
  const legacyVerified = await openVerifiedMediaDownload(legacyMediaKey);
  if (!legacyVerified) {
    if (
      downloadGeneration(clientId) === generation
      && mediaDownloadRegistry.has(mediaKey)
    ) {
      const concurrent = await openVerifiedMediaDownload(mediaKey);
      if (concurrent) {
        await concurrent.handle.close().catch(() => {});
        if (downloadGeneration(clientId) === generation) {
          return mediaDownloadStatusFromRecord(concurrent.record);
        }
      }
    }
    return emptyMediaDownloadStatus();
  }
  await legacyVerified.handle.close().catch(() => {});

  if (downloadGeneration(clientId) !== generation) {
    return emptyMediaDownloadStatus();
  }

  if (mediaDownloadRegistry.has(mediaKey)) {
    const concurrent = await openVerifiedMediaDownload(mediaKey);
    if (!concurrent) return emptyMediaDownloadStatus();
    await concurrent.handle.close().catch(() => {});
    if (downloadGeneration(clientId) !== generation) {
      return emptyMediaDownloadStatus();
    }
    return mediaDownloadStatusFromRecord(concurrent.record);
  }

  if (mediaDownloadRegistry.get(legacyMediaKey) !== legacyVerified.record) {
    if (
      downloadGeneration(clientId) === generation
      && mediaDownloadRegistry.has(mediaKey)
    ) {
      const concurrent = await openVerifiedMediaDownload(mediaKey);
      if (concurrent) {
        await concurrent.handle.close().catch(() => {});
        if (downloadGeneration(clientId) === generation) {
          return mediaDownloadStatusFromRecord(concurrent.record);
        }
      }
    }
    return emptyMediaDownloadStatus();
  }

  const migratedRecord: MediaDownloadRecord = {
    ...legacyVerified.record,
    mediaKey,
  };
  const cachedFingerprint = verifiedFingerprints.get(legacyMediaKey);
  mediaDownloadRegistry.delete(legacyMediaKey);
  verifiedFingerprints.delete(legacyMediaKey);
  inflightVerifications.delete(legacyMediaKey);
  mediaDownloadRegistry.set(mediaKey, migratedRecord);
  if (cachedFingerprint) {
    setCachedFingerprint(mediaKey, cachedFingerprint);
  } else if (legacyVerified.stats.ino !== 0n) {
    warmVerifiedMediaDownloadFingerprint(mediaKey, migratedRecord, legacyVerified.stats);
  }

  await saveMediaDownloadRegistry();
  if (
    downloadGeneration(clientId) !== generation
    || mediaDownloadRegistry.get(mediaKey) !== migratedRecord
  ) {
    return emptyMediaDownloadStatus();
  }
  return mediaDownloadStatusFromRecord(migratedRecord);
}

export function mediaDownloadPreviewUrl(
  record: Pick<MediaDownloadRecord, "mediaKey">,
): string {
  return `${MEDIA_DOWNLOAD_SCHEME}://local/${encodeURIComponent(record.mediaKey)}`;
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
    case ".mov":
      return "video/quicktime";
    case ".mp3":
      return "audio/mpeg";
    case ".mp4":
      return "video/mp4";
    case ".mpeg":
    case ".mpg":
      return "video/mpeg";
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
      return "application/octet-stream";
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

export async function recordCompletedMediaDownload(
  input: CompletedMediaDownloadInput,
): Promise<MediaDownloadRecord | null> {
  if (
    !isValidMediaDownloadKey(input.mediaKey)
    || downloadKeyClientId(input.mediaKey) !== input.clientId
    || !isValidMediaDownloadSha256(input.sha256)
    || !Number.isSafeInteger(input.size)
    || input.size < 0
  ) {
    return null;
  }
  if (input.generation !== downloadGeneration(input.clientId)) return null;

  await loadMediaDownloadRegistry();
  if (input.generation !== downloadGeneration(input.clientId)) return null;

  const record: MediaDownloadRecord = {
    clientId: input.clientId,
    downloadedAt: Date.now(),
    filename: sanitizeDownloadFilename(path.basename(input.filePath) || input.filename),
    mediaKey: input.mediaKey,
    path: input.filePath,
    sha256: input.sha256.toLowerCase(),
    size: input.size,
  };

  verifiedFingerprints.delete(input.mediaKey);
  inflightVerifications.delete(input.mediaKey);
  mediaDownloadRegistry.set(input.mediaKey, record);
  await saveMediaDownloadRegistry();
  if (
    input.generation !== downloadGeneration(input.clientId)
    || mediaDownloadRegistry.get(input.mediaKey) !== record
  ) {
    return null;
  }
  return record;
}

export async function openMediaDownload(
  mediaKey: string,
  mode: "open" | "show",
  parent?: BrowserWindow | null,
  assertMayWrite?: (owner: string) => void,
): Promise<MediaDownloadOpenResult> {
  const clientId = downloadKeyClientId(mediaKey);
  if (!clientId) return { ok: false, reason: "missing" };
  if (assertMayWrite) {
    try {
      assertMayWrite(clientId);
    } catch {
      return { ok: false, reason: "missing" };
    }
  }

  const generation = downloadGeneration(clientId);
  const record = await getExistingMediaDownloadRecord(mediaKey);
  if (!record) return { ok: false, reason: "missing" };
  if (assertMayWrite) {
    try {
      assertMayWrite(clientId);
    } catch {
      return { ok: false, reason: "missing" };
    }
  }
  if (downloadGeneration(clientId) !== generation) {
    return { ok: false, reason: "missing" };
  }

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
    buttons: [
      t("common.actions.cancel", { defaultValue: "Cancel" }),
      t("common.actions.open", { defaultValue: "Open" }),
    ],
    cancelId: 0,
    defaultId: 0,
    noLink: true,
  });
  if (response !== 1) return { ok: false, reason: "cancelled" };

  // A native dialog can stay open while the account signs out, retires, or the file changes.
  if (assertMayWrite) {
    try {
      assertMayWrite(clientId);
    } catch {
      return { ok: false, reason: "missing" };
    }
  }
  if (downloadGeneration(clientId) !== generation) {
    return { ok: false, reason: "missing" };
  }
  if (await getExistingMediaDownloadRecord(mediaKey) !== record) {
    return { ok: false, reason: "missing" };
  }
  const error = await shell.openPath(record.path);
  return error ? { ok: false, reason: "open_failed" } : { ok: true };
}

export async function readMediaDownload(
  mediaKey: string,
  options?: { platform?: NodeJS.Platform },
): Promise<MediaDownloadReadResult> {
  await loadMediaDownloadRegistry();
  const record = mediaDownloadRegistry.get(mediaKey);
  if (!record) return { ok: false, reason: "missing" };

  if (!isValidMediaDownloadSha256(record.sha256)) {
    invalidateMediaDownloadRecord(mediaKey);
    return { ok: false, reason: "missing" };
  }

  let opened: { handle: fs.promises.FileHandle; stats: fs.BigIntStats };
  try {
    opened = await openRegularFileReadOnly(record.path, options?.platform);
  } catch {
    invalidateMediaDownloadRecord(mediaKey);
    return { ok: false, reason: "missing" };
  }

  const { handle, stats } = opened;
  try {
    if (
      stats.size > BigInt(Number.MAX_SAFE_INTEGER)
      || (record.size !== null && BigInt(record.size) !== stats.size)
    ) {
      invalidateMediaDownloadRecord(mediaKey);
      return { ok: false, reason: "missing" };
    }

    if (stats.size > BigInt(MAX_READ_MEDIA_DOWNLOAD_BYTES)) {
      return { ok: false, reason: "too_large" };
    }

    const byteSize = Number(stats.size);
    const arrayBuffer = new ArrayBuffer(byteSize);
    const bytes = new Uint8Array(arrayBuffer);
    let offset = 0;
    while (offset < byteSize) {
      const { bytesRead } = await handle.read(bytes, offset, byteSize - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    if (offset !== byteSize) {
      invalidateMediaDownloadRecord(mediaKey);
      return { ok: false, reason: "missing" };
    }

    const actualSha256 = crypto.createHash("sha256").update(bytes).digest("hex");
    if (actualSha256 !== record.sha256.toLowerCase()) {
      invalidateMediaDownloadRecord(mediaKey);
      return { ok: false, reason: "missing" };
    }

    if (mediaDownloadRegistry.get(mediaKey) !== record) {
      return { ok: false, reason: "missing" };
    }

    if (stats.ino !== 0n) {
      setCachedFingerprint(mediaKey, {
        path: record.path,
        sha256: actualSha256,
        size: stats.size,
        dev: stats.dev,
        ino: stats.ino,
        mtimeNs: stats.mtimeNs,
        ctimeNs: stats.ctimeNs,
      });
    }

    return {
      bytes,
      mimeType: mediaDownloadContentType(record.filename),
      ok: true,
    };
  } catch {
    invalidateMediaDownloadRecord(mediaKey);
    return { ok: false, reason: "missing" };
  } finally {
    await handle.close().catch(() => {});
  }
}
