import { parseCachedEmojiUrl } from "../../electron/cached-emoji-url";
import { isMxcUrl } from "../../electron/mxc-uri";
export { isMxcUrl } from "../../electron/mxc-uri";

const MEDIA_THUMBNAIL_CACHE_SCHEME = "tungstn-media-cache";
const MEDIA_PLAYBACK_SCHEME = "tungstn-media-playback";
const ANIMATION_PROBE_VERSION = "2";

export type MediaThumbnailCachePurpose = "timeline-image-preview" | "avatar" | "emoticon";
export type MediaThumbnailCacheMethod = "scale" | "crop";
export type AvatarThumbnailSize = "xs" | "sm" | "md" | "lg" | "xl" | "2xl" | "3xl" | "4xl" | "5xl" | "6xl";

const AVATAR_THUMBNAIL_DIMENSION_BY_SIZE: Record<AvatarThumbnailSize, number> = {
  xs: 64,
  sm: 64,
  md: 96,
  lg: 96,
  xl: 160,
  "2xl": 160,
  "3xl": 320,
  "4xl": 320,
  "5xl": 320,
  "6xl": 320,
};

function normalizedImageMimeType(mimeType: string | null | undefined): string | null {
  const normalized = mimeType?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!/^image\/[a-z0-9.+-]+$/.test(normalized)) return null;
  return normalized;
}

function normalizedMediaMimeType(mimeType: string | null | undefined): string | null {
  const normalized = mimeType?.split(";")[0]?.trim().toLowerCase() ?? "";
  return normalized || null;
}

export function avatarThumbnailDimension(size: AvatarThumbnailSize): number {
  return AVATAR_THUMBNAIL_DIMENSION_BY_SIZE[size];
}

export function buildMediaThumbnailCacheUrl({
  animated = false,
  clientId,
  encryptedSourceToken,
  height,
  method,
  mimeType,
  originalSource,
  purpose,
  source,
  width,
}: {
  animated?: boolean;
  clientId: string;
  encryptedSourceToken?: string | null;
  height: number;
  method: MediaThumbnailCacheMethod;
  mimeType?: string | null;
  originalSource?: string | null;
  purpose: MediaThumbnailCachePurpose;
  source?: string | null;
  width: number;
}): string {
  const params = new URLSearchParams({
    animated: animated ? "true" : "false",
    clientId,
    height: String(height),
    method,
    purpose,
    width: String(width),
  });

  if (encryptedSourceToken) {
    params.set("encryptedSourceToken", encryptedSourceToken);
  } else if (source) {
    params.set("source", source);
    params.set("originalSource", originalSource ?? source);
  }

  const normalized = normalizedImageMimeType(mimeType);
  if (normalized) params.set("mimeType", normalized);

  return `${MEDIA_THUMBNAIL_CACHE_SCHEME}://thumbnail?${params.toString()}`;
}

export function buildAvatarThumbnailCacheUrl({
  clientId,
  size,
  source,
}: {
  clientId?: string | null;
  size: AvatarThumbnailSize;
  source?: string | null;
}): string | null {
  if (!clientId || !isMxcUrl(source)) return null;
  const dimension = avatarThumbnailDimension(size);
  return buildMediaThumbnailCacheUrl({
    clientId,
    height: dimension,
    method: "crop",
    originalSource: source,
    purpose: "avatar",
    source,
    width: dimension,
  });
}

export function buildTimelineImagePreviewCacheUrl({
  animated = false,
  clientId,
  height,
  method = "scale",
  mimeType,
  originalSource,
  source,
  width,
}: {
  animated?: boolean;
  clientId?: string | null;
  height: number;
  method?: MediaThumbnailCacheMethod;
  mimeType?: string | null;
  originalSource?: string | null;
  source?: string | null;
  width: number;
}): string | null {
  if (!clientId || !isMxcUrl(source) || (originalSource != null && !isMxcUrl(originalSource))) return null;

  return buildMediaThumbnailCacheUrl({
    animated,
    clientId,
    height,
    method,
    mimeType,
    originalSource: originalSource ?? source,
    purpose: "timeline-image-preview",
    source,
    width,
  });
}

export function buildEmoticonThumbnailCacheUrl({
  animated = false,
  clientId,
  height,
  mimeType,
  originalSource,
  source,
  width,
}: {
  animated?: boolean;
  clientId?: string | null;
  height: number;
  mimeType?: string | null;
  originalSource?: string | null;
  source?: string | null;
  width: number;
}): string | null {
  if (!clientId || !isMxcUrl(source) || (originalSource != null && !isMxcUrl(originalSource))) return null;

  return buildMediaThumbnailCacheUrl({
    animated,
    clientId,
    height,
    method: "scale",
    mimeType,
    originalSource: originalSource ?? source,
    purpose: "emoticon",
    source,
    width,
  });
}

export function buildOriginalMediaCacheUrl({
  animatedOnly = false,
  clientId,
  mimeType,
  purpose,
  source,
}: {
  animatedOnly?: boolean;
  clientId?: string | null;
  mimeType?: string | null;
  purpose?: "emoticon";
  source?: string | null;
}): string | null {
  if (!clientId || !isMxcUrl(source)) return null;

  const params = new URLSearchParams({ source });
  if (animatedOnly) {
    params.set("animatedOnly", "true");
    params.set("animationProbeVersion", ANIMATION_PROBE_VERSION);
  }
  if (clientId) params.set("clientId", clientId);
  if (purpose === "emoticon") params.set("purpose", "emoticon");

  const normalized = normalizedMediaMimeType(mimeType);
  if (normalized) params.set("mimeType", normalized);

  return `${MEDIA_PLAYBACK_SCHEME}://media?${params.toString()}`;
}

export function scopedMediaUrl(clientId: string | null | undefined, source: string | null | undefined): string | undefined {
  return buildOriginalMediaCacheUrl({ clientId, source }) ?? undefined;
}


export function scopedEmoticonUrl(clientId: string | null | undefined, source: string | null | undefined): string | undefined {
  if (source && clientId && parseCachedEmojiUrl(source)?.clientId === clientId) return source;
  return buildOriginalMediaCacheUrl({ clientId, purpose: "emoticon", source }) ?? undefined;
}
