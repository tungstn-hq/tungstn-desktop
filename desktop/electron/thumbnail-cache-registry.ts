import { protocolContentType, sniffMediaContentType } from "./media-protocol-utils";
import { createHash } from "crypto";
import { MAX_EMOTICON_BYTES } from "./remote-image-contract";
import { MEDIA_THUMBNAIL_CACHE_SCHEME } from "./thumbnail-cache-constants";

export type ThumbnailCacheMethod = "scale" | "crop";
export type ThumbnailCachePurpose = "timeline-image-preview" | "avatar" | "emoticon";
export type ThumbnailCacheSourceKind = "plain" | "encrypted";

export const MAX_EMOTICON_THUMBNAIL_DIMENSION = 256;
export const MAX_EMOTICON_THUMBNAIL_BYTES = MAX_EMOTICON_BYTES;

export interface ThumbnailCacheRequest {
  animated: boolean;
  clientId: string;
  encryptedSourceToken: string | null;
  expectedMimeType: string | null;
  height: number;
  method: ThumbnailCacheMethod;
  originalSource: string;
  purpose: ThumbnailCachePurpose;
  source: string;
  sourceKind: ThumbnailCacheSourceKind;
  width: number;
}

// The SDK owns plain media caching. Derived decrypted thumbnails stay in RAM.
interface CachedThumbnail {
  bytes: Buffer;
  clientId: string;
  mimeType: string;
  expires: number;
}
const thumbnails = new Map<string, CachedThumbnail>();
const MAX_BYTES = 16 * 1024 * 1024;
const MAX_AGE_MS = 5 * 60_000;
let byteLength = 0;
export const THUMBNAIL_CACHE_PURPOSE: ThumbnailCachePurpose = "timeline-image-preview";

function forget(key: string, entry: CachedThumbnail): void {
  thumbnails.delete(key);
  byteLength -= entry.bytes.length;
}

export function invalidateThumbnailCacheForClient(clientId: string): void {
  for (const [key, entry] of thumbnails) if (entry.clientId === clientId) forget(key, entry);
}

export function readValidThumbnailCache(key: string): CachedThumbnail | null {
  const entry = thumbnails.get(key);
  if (!entry) return null;
  if (entry.expires > Date.now()) return entry;
  forget(key, entry);
  return null;
}

export function rememberThumbnailCacheBytes(clientId: string, key: string, bytes: Buffer, mimeType: string): void {
  if (bytes.length > MAX_BYTES) return;
  const previous = thumbnails.get(key);
  if (previous) forget(key, previous);
  for (const [oldKey, entry] of thumbnails) {
    if (byteLength + bytes.length <= MAX_BYTES && entry.expires > Date.now()) break;
    forget(oldKey, entry);
  }
  thumbnails.set(key, { clientId, bytes, mimeType, expires: Date.now() + MAX_AGE_MS });
  byteLength += bytes.length;
}

export function hashBufferSha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function isThumbnailCacheMethod(value: unknown): value is ThumbnailCacheMethod {
  return value === "scale" || value === "crop";
}

export function isThumbnailCachePurpose(value: unknown): value is ThumbnailCachePurpose {
  return value === "timeline-image-preview" || value === "avatar" || value === "emoticon";
}

export function isValidThumbnailDimension(
  value: unknown,
  purpose?: ThumbnailCachePurpose,
): value is number {
  const maxDimension = purpose === "emoticon" ? MAX_EMOTICON_THUMBNAIL_DIMENSION : 8192;
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= maxDimension;
}

export function normalizedImageMimeType(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!protocolContentType(normalized).startsWith("image/")) return null;
  return normalized;
}

export function sniffThumbnailContentType(bytes: Buffer, ...fallbacks: unknown[]): string {
  const hint = fallbacks.map(normalizedImageMimeType).find(Boolean);
  return sniffMediaContentType(bytes, hint);
}

export { MEDIA_THUMBNAIL_CACHE_SCHEME };
