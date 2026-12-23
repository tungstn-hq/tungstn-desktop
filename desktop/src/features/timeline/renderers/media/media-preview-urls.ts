import { useEffect, useState } from "react";
import { registerEncryptedThumbnailSource } from "@/core/platform/media-downloads";
import {
  buildMediaThumbnailCacheUrl,
  buildOriginalMediaCacheUrl,
  buildTimelineImagePreviewCacheUrl,
  isMxcUrl,
} from "@/shared/media-thumbnail-cache-url";

const TIMELINE_THUMBNAIL_BASE_WIDTH = 800;
const TIMELINE_THUMBNAIL_BASE_HEIGHT = 600;
const TIMELINE_THUMBNAIL_LARGE_IMAGE_BYTES = 512 * 1024;

export interface EncryptedThumbnailSourceToken {
  failed: boolean;
  pending: boolean;
  token: string | null;
}

function timelineThumbnailTarget(): { width: number; height: number } {
  const ratio = typeof window === "undefined" ? 1 : Math.max(1, window.devicePixelRatio || 1);
  return {
    width: Math.round(TIMELINE_THUMBNAIL_BASE_WIDTH * ratio),
    height: Math.round(TIMELINE_THUMBNAIL_BASE_HEIGHT * ratio),
  };
}

export function shouldRequestTimelineThumbnail({
  height,
  size,
  target,
  thumbnailUrl,
  width,
}: {
  height: number | null;
  size?: number | null;
  target: { width: number; height: number };
  thumbnailUrl?: string | null;
  width: number | null;
}): boolean {
  if (isMxcUrl(thumbnailUrl)) return true;
  if (width == null || height == null) {
    return size == null || size > TIMELINE_THUMBNAIL_LARGE_IMAGE_BYTES;
  }
  return width > target.width || height > target.height || (size ?? 0) > TIMELINE_THUMBNAIL_LARGE_IMAGE_BYTES;
}

export function useEncryptedThumbnailSourceToken({
  clientId,
  enabled,
  sourceJson,
}: {
  clientId?: string | null;
  enabled: boolean;
  sourceJson?: string | null;
}): EncryptedThumbnailSourceToken {
  const [state, setState] = useState<EncryptedThumbnailSourceToken>({
    failed: false,
    pending: false,
    token: null,
  });

  useEffect(() => {
    if (!enabled || !clientId || !sourceJson) {
      setState({ failed: false, pending: false, token: null });
      return;
    }

    let cancelled = false;
    setState({ failed: false, pending: true, token: null });
    void registerEncryptedThumbnailSource({ clientId, sourceJson })
      .then((result) => {
        if (!cancelled) setState({ failed: false, pending: false, token: result.token });
      })
      .catch(() => {
        if (!cancelled) setState({ failed: true, pending: false, token: null });
      });

    return () => {
      cancelled = true;
    };
  }, [clientId, enabled, sourceJson]);

  return state;
}

export function resolveCachedImagePreviewUrl({
  clientId,
  encryptedSourceToken,
  height,
  mimeType,
  previewMedia,
  size,
  sourceJson,
  thumbnailMimeType,
  thumbnailUrl,
  url,
  width,
}: {
  clientId?: string | null;
  encryptedSourceToken?: string | null;
  height: number | null;
  mimeType?: string | null;
  previewMedia: boolean;
  size?: number | null;
  sourceJson?: string | null;
  thumbnailMimeType?: string | null;
  thumbnailUrl?: string | null;
  url: string;
  width: number | null;
}): string | null {
  if (!previewMedia || !clientId) return null;

  const target = timelineThumbnailTarget();
  if (sourceJson) {
    if (!encryptedSourceToken) return null;
    return buildMediaThumbnailCacheUrl({
      clientId,
      encryptedSourceToken,
      height: target.height,
      method: "scale",
      mimeType,
      purpose: "timeline-image-preview",
      width: target.width,
    });
  }

  if (!isMxcUrl(url)) return null;
  if (!shouldRequestTimelineThumbnail({ height, size, target, thumbnailUrl, width })) {
    return null;
  }

  const source = thumbnailUrl && isMxcUrl(thumbnailUrl) ? thumbnailUrl : url;
  return buildTimelineImagePreviewCacheUrl({
    clientId,
    height: target.height,
    mimeType: source === thumbnailUrl ? thumbnailMimeType : mimeType,
    originalSource: url,
    source,
    width: target.width,
  });
}

export function resolveImagePreviewDisplayUrl({
  cachedThumbnailUrl,
  failedImageUrls,
}: {
  cachedThumbnailUrl: string | null;
  clientId?: string | null;
  failedImageUrls: readonly string[];
  thumbnailUrl?: string | null;
}): { previewImageUrl: string | null; useCachedThumbnailPreview: boolean } {
  const useCachedThumbnailPreview = Boolean(
    cachedThumbnailUrl && !failedImageUrls.includes(cachedThumbnailUrl),
  );
  if (useCachedThumbnailPreview) {
    return { previewImageUrl: cachedThumbnailUrl, useCachedThumbnailPreview };
  }

  return {
    previewImageUrl: null,
    useCachedThumbnailPreview,
  };
}

export function resolveOriginalVideoUrl({
  clientId,
  downloadStatusReady,
  isLocalSendQueueUrl,
  mimeType,
  sourceJson,
  url,
}: {
  clientId?: string | null;
  downloadStatusReady: boolean;
  isLocalSendQueueUrl: boolean;
  mimeType?: string | null;
  sourceJson?: string | null;
  url: string;
}): string | null {
  if (!downloadStatusReady || sourceJson || isLocalSendQueueUrl) return null;
  return buildOriginalMediaCacheUrl({ clientId, mimeType, source: url });
}
