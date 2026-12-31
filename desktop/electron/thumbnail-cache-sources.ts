import { runRemoteImage } from "./remote-image-service";
import { isMxcUrl } from "./mxc-uri";
import { sniffEmoticonRasterContentType } from "./media-protocol-utils";
import {
  decodeBoundedBase64,
  decodeRemoteImageBase64,
  MAX_EMOTICON_BYTES,
} from "./remote-image-contract";
import {
  MAX_EMOTICON_THUMBNAIL_DIMENSION,
  THUMBNAIL_CACHE_PURPOSE,
  hashBufferSha256,
  isThumbnailCacheMethod,
  isThumbnailCachePurpose,
  isValidThumbnailDimension,
  normalizedImageMimeType,
  readValidThumbnailCache,
  rememberThumbnailCacheBytes,
  sniffThumbnailContentType,
  type ThumbnailCachePurpose,
  type ThumbnailCacheRequest,
} from "./thumbnail-cache-registry";
import { MEDIA_THUMBNAIL_CACHE_SCHEME } from "./thumbnail-cache-constants";

export type ThumbnailSidecarCommand =
  | "fetch_media_thumbnail"
  | "fetch_emoticon_thumbnail"
  | "fetch_media_source";
export type SidecarInvoke = (command: ThumbnailSidecarCommand, args: unknown) => Promise<unknown>;

interface EncryptedThumbnailSourceRegistration {
  clientId: string;
  lastAccessedAt: number;
  registeredAt: number;
  sourceJson: string;
  token: string;
}

interface NegativeThumbnailCacheEntry {
  clientId: string;
  expiresAt: number;
  status: 415 | 502;
}

interface InFlightThumbnailEntry {
  clientId: string;
  token: symbol;
  promise: Promise<{ bytes: Buffer; mimeType: string }>;
}

export class CachedThumbnailFailureError extends Error {
  readonly status: 415 | 502;

  constructor(status: 415 | 502 = 502) {
    super("Thumbnail fetch failed (cached)");
    this.name = "CachedThumbnailFailureError";
    this.status = status;
  }
}

export class UnsupportedThumbnailMediaTypeError extends Error {
  constructor() {
    super("Unsupported thumbnail media type");
    this.name = "UnsupportedThumbnailMediaTypeError";
  }
}

class EncryptedThumbnailSessionExpiredError extends Error {
  constructor() {
    super("Thumbnail session expired");
    this.name = "EncryptedThumbnailSessionExpiredError";
  }
}

const encryptedThumbnailSources = new Map<string, EncryptedThumbnailSourceRegistration>();
const inFlightThumbnails = new Map<string, InFlightThumbnailEntry>();
const negativeThumbnailCache = new Map<string, NegativeThumbnailCacheEntry>();
const thumbnailClientGenerations = new Map<string, number>();
const ENCRYPTED_THUMBNAIL_SOURCE_MAX_ENTRIES = 5_000;
const ENCRYPTED_THUMBNAIL_SOURCE_MAX_AGE_MS = 2 * 60 * 60 * 1000;
const ENCRYPTED_THUMBNAIL_SOURCE_MAX_JSON_BYTES = 64 * 1024;
const NEGATIVE_THUMBNAIL_CACHE_MAX_ENTRIES = 1_024;
const NEGATIVE_THUMBNAIL_CACHE_TTL_MS = 60_000;

function thumbnailClientGeneration(clientId: string): number {
  return thumbnailClientGenerations.get(clientId) ?? 0;
}

function thumbnailNegativeCacheTtlMs(error: unknown): number {
  if (typeof error === "object" && error !== null && "retryAfterMs" in error) {
    const retryAfterMs = (error as { retryAfterMs?: unknown }).retryAfterMs;
    if (
      typeof retryAfterMs === "number"
      && Number.isFinite(retryAfterMs)
      && retryAfterMs > 0
    ) {
      return Math.max(NEGATIVE_THUMBNAIL_CACHE_TTL_MS, retryAfterMs);
    }
  }
  return NEGATIVE_THUMBNAIL_CACHE_TTL_MS;
}

function readNegativeThumbnailCache(cacheKey: string): NegativeThumbnailCacheEntry | null {
  const entry = negativeThumbnailCache.get(cacheKey);
  if (!entry) return null;
  if (Date.now() >= entry.expiresAt) {
    negativeThumbnailCache.delete(cacheKey);
    return null;
  }
  negativeThumbnailCache.delete(cacheKey);
  negativeThumbnailCache.set(cacheKey, entry);
  return entry;
}

function recordNegativeThumbnailFailure(
  clientId: string,
  cacheKey: string,
  startGeneration: number,
  error: unknown,
  status: 415 | 502 = 502,
): void {
  if (thumbnailClientGeneration(clientId) !== startGeneration) return;
  negativeThumbnailCache.delete(cacheKey);
  while (negativeThumbnailCache.size >= NEGATIVE_THUMBNAIL_CACHE_MAX_ENTRIES) {
    const oldest = negativeThumbnailCache.keys().next();
    if (oldest.done) break;
    negativeThumbnailCache.delete(oldest.value);
  }
  negativeThumbnailCache.set(cacheKey, {
    clientId,
    expiresAt: Date.now() + thumbnailNegativeCacheTtlMs(error),
    status,
  });
}

export function clearThumbnailFetchStateForClient(clientId: string): void {
  thumbnailClientGenerations.set(clientId, thumbnailClientGeneration(clientId) + 1);
  for (const [key, entry] of [...negativeThumbnailCache.entries()]) {
    if (entry.clientId === clientId) negativeThumbnailCache.delete(key);
  }
  for (const [key, entry] of [...inFlightThumbnails.entries()]) {
    if (entry.clientId === clientId) inFlightThumbnails.delete(key);
  }
}

function isValidEncryptedThumbnailSourceToken(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function isValidEncryptedThumbnailSourceJson(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0) return false;
  if (Buffer.byteLength(value, "utf8") > ENCRYPTED_THUMBNAIL_SOURCE_MAX_JSON_BYTES) return false;
  try {
    const parsed = JSON.parse(value) as { file?: { url?: string } } | null;
    return isMxcUrl(parsed?.file?.url);
  } catch {
    return false;
  }
}

function parseThumbnailDimension(
  value: string | null,
  purpose?: ThumbnailCachePurpose,
): number | null {
  if (!value) return null;
  const parsed = Number(value);
  return isValidThumbnailDimension(parsed, purpose) ? parsed : null;
}

function encryptedThumbnailSourceToken(clientId: string, sourceJson: string): string {
  return hashBufferSha256(Buffer.from(JSON.stringify({ clientId, sourceJson })));
}

function cleanupEncryptedThumbnailSources(): void {
  const now = Date.now();
  const records = [...encryptedThumbnailSources.values()].sort((a, b) => a.lastAccessedAt - b.lastAccessedAt);
  for (const record of records) {
    const expired = now - record.lastAccessedAt > ENCRYPTED_THUMBNAIL_SOURCE_MAX_AGE_MS;
    const overCount = encryptedThumbnailSources.size > ENCRYPTED_THUMBNAIL_SOURCE_MAX_ENTRIES;
    if (!expired && !overCount) continue;
    encryptedThumbnailSources.delete(record.token);
  }
}

export function clearEncryptedThumbnailSourcesForClient(clientId: string): void {
  for (const record of encryptedThumbnailSources.values()) {
    if (record.clientId === clientId) encryptedThumbnailSources.delete(record.token);
  }
}

export function registerEncryptedThumbnailSource(
  clientId: string,
  sourceJson: string,
): { token: string } {
  if (!clientId || clientId.length > 512) throw new Error("Invalid thumbnail source client");
  if (!isValidEncryptedThumbnailSourceJson(sourceJson)) throw new Error("Invalid encrypted thumbnail source");
  const now = Date.now();
  const token = encryptedThumbnailSourceToken(clientId, sourceJson);
  encryptedThumbnailSources.set(token, { clientId, lastAccessedAt: now, registeredAt: now, sourceJson, token });
  cleanupEncryptedThumbnailSources();
  return { token };
}

function takeEncryptedThumbnailSource(clientId: string, token: string): EncryptedThumbnailSourceRegistration | null {
  const record = encryptedThumbnailSources.get(token);
  if (!record || record.clientId !== clientId) return null;
  record.lastAccessedAt = Date.now();
  return record;
}

export function parseThumbnailCacheRequest(rawUrl: string): ThumbnailCacheRequest | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== `${MEDIA_THUMBNAIL_CACHE_SCHEME}:`) return null;
  if (parsed.hostname !== "thumbnail") return null;
  const source = parsed.searchParams.get("source");
  const encryptedSourceToken = parsed.searchParams.get("encryptedSourceToken");
  const clientId = parsed.searchParams.get("clientId");
  const method = parsed.searchParams.get("method") ?? "scale";
  const purpose = parsed.searchParams.get("purpose") ?? THUMBNAIL_CACHE_PURPOSE;
  if (!isThumbnailCachePurpose(purpose)) return null;
  const width = parseThumbnailDimension(parsed.searchParams.get("width"), purpose);
  const height = parseThumbnailDimension(parsed.searchParams.get("height"), purpose);
  if (!clientId || clientId.length > 512 || !width || !height || !isThumbnailCacheMethod(method)) return null;

  if (isMxcUrl(source)) {
    const originalSource = parsed.searchParams.get("originalSource") ?? source;
    if (!isMxcUrl(originalSource)) return null;
    return {
      animated: parsed.searchParams.get("animated") === "true",
      clientId,
      encryptedSourceToken: null,
      expectedMimeType: normalizedImageMimeType(parsed.searchParams.get("mimeType")),
      height,
      method,
      originalSource,
      purpose,
      source,
      sourceKind: "plain",
      width,
    };
  }

  if (isValidEncryptedThumbnailSourceToken(encryptedSourceToken)) {
    const sourceIdentity = `encrypted:${encryptedSourceToken}`;
    return {
      animated: false,
      clientId,
      encryptedSourceToken,
      expectedMimeType: normalizedImageMimeType(parsed.searchParams.get("mimeType")),
      height,
      method,
      originalSource: sourceIdentity,
      purpose,
      source: sourceIdentity,
      sourceKind: "encrypted",
      width,
    };
  }
  return null;
}

function thumbnailCacheKey(request: ThumbnailCacheRequest): string {
  return hashBufferSha256(Buffer.from(JSON.stringify({
    animated: request.animated,
    clientId: request.clientId,
    height: request.height,
    method: request.method,
    originalSource: request.originalSource,
    purpose: request.purpose,
    source: request.source,
    sourceKind: request.sourceKind,
    width: request.width,
  })));
}

export async function loadThumbnailBytes(
  request: ThumbnailCacheRequest,
  sidecarInvoke: SidecarInvoke,
): Promise<{ bytes: Buffer; mimeType: string }> {
  if (
    request.purpose === "emoticon"
    && (
      request.width > MAX_EMOTICON_THUMBNAIL_DIMENSION
      || request.height > MAX_EMOTICON_THUMBNAIL_DIMENSION
    )
  ) {
    throw new Error("Emoticon thumbnail dimensions exceed limit");
  }

  const cacheKey = thumbnailCacheKey(request);

  if (request.sourceKind === "plain") {
    const cachedFailure = readNegativeThumbnailCache(cacheKey);
    if (cachedFailure) {
      throw new CachedThumbnailFailureError(cachedFailure.status);
    }
    const existing = inFlightThumbnails.get(cacheKey);
    if (existing) return existing.promise;

    const startGeneration = thumbnailClientGeneration(request.clientId);
    const token = Symbol("plain-thumbnail-in-flight");
    const promise = (async () => {
      try {
        const command: ThumbnailSidecarCommand = request.purpose === "emoticon"
          ? "fetch_emoticon_thumbnail"
          : "fetch_media_thumbnail";
        const result = (await sidecarInvoke(command, {
          animated: request.animated,
          clientId: request.clientId,
          height: request.height,
          method: request.method,
          url: request.source,
          width: request.width,
        })) as { data: string; mimeType?: string | null };
        if (request.purpose === "emoticon") {
          const bytes = decodeBoundedBase64(
            result.data,
            MAX_EMOTICON_BYTES,
            "Emoticon thumbnail exceeds byte limit",
          );
          const sniffedMime = sniffEmoticonRasterContentType(bytes);
          if (!sniffedMime) {
            throw new UnsupportedThumbnailMediaTypeError();
          }
          return { bytes, mimeType: sniffedMime };
        }
        const bytes = decodeRemoteImageBase64(result.data);
        return {
          bytes,
          mimeType: sniffThumbnailContentType(
            bytes,
            result.mimeType,
            request.expectedMimeType,
          ),
        };
      } catch (error) {
        const status = error instanceof UnsupportedThumbnailMediaTypeError ? 415 : 502;
        recordNegativeThumbnailFailure(request.clientId, cacheKey, startGeneration, error, status);
        throw error;
      } finally {
        if (inFlightThumbnails.get(cacheKey)?.token === token) {
          inFlightThumbnails.delete(cacheKey);
        }
      }
    })();

    inFlightThumbnails.set(cacheKey, { clientId: request.clientId, token, promise });
    return promise;
  }

  // The SDK owns caching for Matrix media and server-generated thumbnails.
  // Encrypted media is different: the SDK returns decrypted source bytes, but
  // the local derived thumbnail still needs a bounded presentation cache.
  const source = request.encryptedSourceToken
    ? takeEncryptedThumbnailSource(request.clientId, request.encryptedSourceToken)
    : null;
  if (!source) throw new Error("Encrypted thumbnail source is not registered");
  const cached = readValidThumbnailCache(cacheKey);
  if (cached) return { bytes: cached.bytes, mimeType: cached.mimeType };
  const cachedFailure = readNegativeThumbnailCache(cacheKey);
  if (cachedFailure) {
    throw new CachedThumbnailFailureError(cachedFailure.status);
  }
  const existing = inFlightThumbnails.get(cacheKey);
  if (existing) return existing.promise;

  const startGeneration = thumbnailClientGeneration(request.clientId);
  const token = Symbol("encrypted-thumbnail-in-flight");
  const promise = (async () => {
    try {
      const result = (await sidecarInvoke("fetch_media_source", {
        clientId: request.clientId,
        sourceJson: source.sourceJson,
      })) as { data: string; mimeType?: string | null };
      const sourceBytes = request.purpose === "emoticon"
        ? decodeBoundedBase64(
            result.data,
            MAX_EMOTICON_BYTES,
            "Emoticon thumbnail exceeds byte limit",
          )
        : decodeRemoteImageBase64(result.data);
      const bytes = await runRemoteImage(
        { kind: "thumbnail", width: request.width, height: request.height, method: request.method },
        sourceBytes,
      );
      let mimeType: string;
      if (request.purpose === "emoticon") {
        if (bytes.length > MAX_EMOTICON_BYTES) {
          throw new Error("Emoticon thumbnail exceeds byte limit");
        }
        const sniffedMime = sniffEmoticonRasterContentType(bytes);
        if (!sniffedMime) {
          throw new UnsupportedThumbnailMediaTypeError();
        }
        mimeType = sniffedMime;
      } else {
        mimeType = sniffThumbnailContentType(
          bytes,
          "image/png",
          request.expectedMimeType,
        );
      }
      if (encryptedThumbnailSources.get(source.token) !== source) {
        throw new EncryptedThumbnailSessionExpiredError();
      }
      rememberThumbnailCacheBytes(request.clientId, cacheKey, bytes, mimeType);
      return { bytes, mimeType };
    } catch (error) {
      if (!(error instanceof EncryptedThumbnailSessionExpiredError)) {
        const status = error instanceof UnsupportedThumbnailMediaTypeError ? 415 : 502;
        recordNegativeThumbnailFailure(request.clientId, cacheKey, startGeneration, error, status);
      }
      throw error;
    } finally {
      if (inFlightThumbnails.get(cacheKey)?.token === token) {
        inFlightThumbnails.delete(cacheKey);
      }
    }
  })();

  inFlightThumbnails.set(cacheKey, { clientId: request.clientId, token, promise });
  return promise;
}
