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
import { registerActiveWorkspaceResetter } from "@/stores/active-workspace-reset-registry";

type AvatarStatus = "loading" | "ok" | "error";

interface CacheEntry {
  status: AvatarStatus;
  expiresAt: number | null;
}

const MAX_CACHE_ENTRIES = 4_000;
const MAX_PENDING_IMAGES = 256;
const ERROR_TTL_MS = 10 * 60_000;

const cache = new Map<string, CacheEntry>();
const pendingImages = new Map<string, HTMLImageElement>();
const clientGenerations = new Map<string, number>();
let globalGeneration = 0;

function getClientGeneration(clientId: string): number {
  return clientGenerations.get(clientId) ?? 0;
}

function isAnimatedOnlyUrl(url: string): boolean {
  try {
    return new URL(url).searchParams.get("animatedOnly") === "true";
  } catch {
    return url.includes("animatedOnly=true");
  }
}

function extractUrlClientId(url: string): string | null {
  try {
    return new URL(url).searchParams.get("clientId");
  } catch {
    return null;
  }
}

function setCacheEntry(url: string, entry: CacheEntry): void {
  cache.delete(url);
  while (cache.size >= MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next();
    if (oldest.done) break;
    cache.delete(oldest.value);
  }
  cache.set(url, entry);
}

function retainPendingImage(url: string, image: HTMLImageElement): void {
  pendingImages.delete(url);
  pendingImages.set(url, image);
  if (pendingImages.size <= MAX_PENDING_IMAGES) return;

  const oldestUrl = pendingImages.keys().next().value;
  if (oldestUrl) pendingImages.delete(oldestUrl);
}

export const avatarCache = {
  get(url: string): AvatarStatus | undefined {
    const entry = cache.get(url);
    if (!entry) return undefined;
    if (entry.expiresAt !== null && Date.now() >= entry.expiresAt) {
      cache.delete(url);
      return undefined;
    }
    cache.delete(url);
    cache.set(url, entry);
    return entry.status;
  },
  markOk(url: string): void {
    setCacheEntry(url, { status: "ok", expiresAt: null });
    pendingImages.delete(url);
  },
  markError(url: string): void {
    const expiresAt = isAnimatedOnlyUrl(url) ? null : Date.now() + ERROR_TTL_MS;
    setCacheEntry(url, { status: "error", expiresAt });
    pendingImages.delete(url);
  },
  reset(): void {
    globalGeneration += 1;
    clientGenerations.clear();
    cache.clear();
    pendingImages.clear();
  },
  clearForClient(clientId: string): void {
    clientGenerations.set(clientId, getClientGeneration(clientId) + 1);
    for (const url of [...cache.keys()]) {
      if (extractUrlClientId(url) === clientId) cache.delete(url);
    }
    for (const url of [...pendingImages.keys()]) {
      if (extractUrlClientId(url) === clientId) pendingImages.delete(url);
    }
  },
};

registerActiveWorkspaceResetter("avatar-cache", () => {
  avatarCache.reset();
});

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
  const effectiveUrl = avatarCacheUrl(
    url,
    options
      ? { ...options, thumbnail: options.thumbnail ?? !options.animatedOnly }
      : undefined,
  );
  if (!effectiveUrl || avatarCache.get(effectiveUrl) !== undefined || typeof Image === "undefined") {
    return;
  }

  const startGlobal = globalGeneration;
  const clientId = options?.clientId ?? extractUrlClientId(effectiveUrl);
  const startClient = clientId ? getClientGeneration(clientId) : 0;

  setCacheEntry(effectiveUrl, { status: "loading", expiresAt: null });
  const img = new Image();
  img.decoding = "async";
  retainPendingImage(effectiveUrl, img);
  const isCurrent = () =>
    globalGeneration === startGlobal
    && (!clientId || getClientGeneration(clientId) === startClient);
  img.onload = () => {
    if (!isCurrent()) return;
    avatarCache.markOk(effectiveUrl);
  };
  img.onerror = () => {
    if (!isCurrent()) return;
    avatarCache.markError(effectiveUrl);
  };
  img.src = effectiveUrl;
}
