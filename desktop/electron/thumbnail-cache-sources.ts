import { runRemoteImage } from "./remote-image-service";
import { isMxcUrl } from "./mxc-uri";
import { decodeRemoteImageBase64 } from "./remote-image-contract";
import type { CoreCommandId } from "./core-command-ids";
import {
  THUMBNAIL_CACHE_PURPOSE,
  hashBufferSha256,
  isThumbnailCacheMethod,
  isThumbnailCachePurpose,
  isValidThumbnailDimension,
  normalizedImageMimeType,
  readValidThumbnailCache,
  rememberThumbnailCacheBytes,
  sniffThumbnailContentType,
  type ThumbnailCacheRequest,
} from "./thumbnail-cache-registry";
import { MEDIA_THUMBNAIL_CACHE_SCHEME } from "./thumbnail-cache-constants";

export type SidecarInvoke = (command: CoreCommandId, args: unknown) => Promise<unknown>;

interface EncryptedThumbnailSourceRegistration {
  clientId: string;
  lastAccessedAt: number;
  registeredAt: number;
  sourceJson: string;
  token: string;
}

const encryptedThumbnailSources = new Map<string, EncryptedThumbnailSourceRegistration>();
const ENCRYPTED_THUMBNAIL_SOURCE_MAX_ENTRIES = 5_000;
const ENCRYPTED_THUMBNAIL_SOURCE_MAX_AGE_MS = 2 * 60 * 60 * 1000;
const ENCRYPTED_THUMBNAIL_SOURCE_MAX_JSON_BYTES = 64 * 1024;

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

function parseThumbnailDimension(value: string | null): number | null {
  if (!value) return null;
  const parsed = Number(value);
  return isValidThumbnailDimension(parsed) ? parsed : null;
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
  const width = parseThumbnailDimension(parsed.searchParams.get("width"));
  const height = parseThumbnailDimension(parsed.searchParams.get("height"));
  const method = parsed.searchParams.get("method") ?? "scale";
  const purpose = parsed.searchParams.get("purpose") ?? THUMBNAIL_CACHE_PURPOSE;
  if (!clientId || clientId.length > 512 || !width || !height || !isThumbnailCacheMethod(method) || !isThumbnailCachePurpose(purpose)) return null;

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
  if (request.sourceKind === "plain") {
    const result = (await sidecarInvoke("fetch_media_thumbnail", {
      animated: request.animated,
      clientId: request.clientId,
      height: request.height,
      method: request.method,
      url: request.source,
      width: request.width,
    })) as { data: string; mimeType?: string | null };
    const bytes = decodeRemoteImageBase64(result.data);
    return {
      bytes,
      mimeType: sniffThumbnailContentType(
        bytes,
        result.mimeType,
        request.expectedMimeType,
      ),
    };
  }

  // The SDK owns caching for Matrix media and server-generated thumbnails.
  // Encrypted media is different: the SDK returns decrypted source bytes, but
  // the local derived thumbnail still needs a bounded presentation cache.
  const cacheKey = thumbnailCacheKey(request);
  const source = request.encryptedSourceToken
    ? takeEncryptedThumbnailSource(request.clientId, request.encryptedSourceToken)
    : null;
  if (!source) throw new Error("Encrypted thumbnail source is not registered");
  const cached = readValidThumbnailCache(cacheKey);
  if (cached) return { bytes: cached.bytes, mimeType: cached.mimeType };
  const result = (await sidecarInvoke("fetch_media_source", {
    clientId: request.clientId,
    sourceJson: source.sourceJson,
  })) as { data: string; mimeType?: string | null };
  const sourceBytes = decodeRemoteImageBase64(result.data);
  const bytes = await runRemoteImage({ kind: "thumbnail", width: request.width, height: request.height, method: request.method }, sourceBytes);
  const mimeType = sniffThumbnailContentType(
    bytes,
    "image/png",
    request.expectedMimeType,
  );
  if (encryptedThumbnailSources.get(source.token) !== source) throw new Error("Thumbnail session expired");
  rememberThumbnailCacheBytes(request.clientId, cacheKey, bytes, mimeType);
  return { bytes, mimeType };
}
