/**
 * Global avatar presentation state.
 *
 * Matrix media bytes and thumbnails are cached by matrix-sdk. This module only
 * tracks browser image load outcomes so Avatar components can avoid flashing
 * Radix's fallback state for images that have already loaded.
 */

import {
  buildAvatarThumbnailCacheUrl,
  buildOriginalMediaCacheUrl,
  type AvatarThumbnailSize,
} from "@/shared/media-thumbnail-cache-url";

type AvatarStatus = "loading" | "ok" | "error";

const cache = new Map<string, AvatarStatus>();
const pendingImages = new Map<string, HTMLImageElement>();
const MAX_PENDING_IMAGES = 256;

function retainPendingImage(url: string, image: HTMLImageElement): void {
  pendingImages.set(url, image);
  if (pendingImages.size <= MAX_PENDING_IMAGES) return;

  const oldestUrl = pendingImages.keys().next().value;
  if (oldestUrl) pendingImages.delete(oldestUrl);
}

export const avatarCache = {
  get(url: string): AvatarStatus | undefined {
    return cache.get(url);
  },
  markOk(url: string): void {
    cache.set(url, "ok");
  },
  markError(url: string): void {
    cache.set(url, "error");
    pendingImages.delete(url);
  },
};

export function avatarCacheUrl(
  url: string,
  options?: {
    animatedOnly?: boolean;
    clientId?: string | null;
    size?: AvatarThumbnailSize;
    thumbnail?: boolean;
  },
): string {
  if (!options?.clientId) return "";
  if (options.thumbnail) {
    return buildAvatarThumbnailCacheUrl({
      clientId: options.clientId,
      size: options.size ?? "md",
      source: url,
    }) ?? "";
  }
  return buildOriginalMediaCacheUrl({
    animatedOnly: options.animatedOnly,
    clientId: options.clientId,
    source: url,
  }) ?? "";
}

/**
 * Fires a hidden Image load for `url` and records its browser load outcome.
 * The Image is retained only while loading; matrix-sdk owns the media cache.
 */
export function preloadAvatar(
  url: string,
  options?: {
    animatedOnly?: boolean;
    clientId?: string | null;
    size?: AvatarThumbnailSize;
    thumbnail?: boolean;
  },
): void {
  const effectiveUrl = avatarCacheUrl(url, options);
  if (!effectiveUrl || cache.has(effectiveUrl) || typeof Image === "undefined") return;
  cache.set(effectiveUrl, "loading");
  const img = new Image();
  img.decoding = "async";
  retainPendingImage(effectiveUrl, img);
  img.onload = () => {
    cache.set(effectiveUrl, "ok");
    pendingImages.delete(effectiveUrl);
  };
  img.onerror = () => {
    cache.set(effectiveUrl, "error");
    pendingImages.delete(effectiveUrl);
  };
  img.src = effectiveUrl;
}
