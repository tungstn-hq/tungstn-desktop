import { registerActiveWorkspaceResetter } from "@/stores/active-workspace-reset-registry";

type ImageLoadStatus = "loading" | "ok" | "error";

interface ImageStatusEntry {
  status: ImageLoadStatus;
  expiresAt: number | null;
}

const MAX_IMAGE_STATUS_ENTRIES = 2_000;
const MAX_RETAINED_IMAGES = 256;
const IMAGE_ERROR_TTL_MS = 10 * 60_000;

const imageStatus = new Map<string, ImageStatusEntry>();
const retainedImages = new Map<string, HTMLImageElement>();
const clientGenerations = new Map<string, number>();
let globalGeneration = 0;

function getClientGeneration(clientId: string): number {
  return clientGenerations.get(clientId) ?? 0;
}

function extractUrlClientId(url: string): string | null {
  try {
    return new URL(url).searchParams.get("clientId");
  } catch {
    return null;
  }
}

function setStatusEntry(url: string, entry: ImageStatusEntry): void {
  imageStatus.delete(url);
  while (imageStatus.size >= MAX_IMAGE_STATUS_ENTRIES) {
    const oldest = imageStatus.keys().next();
    if (oldest.done) break;
    imageStatus.delete(oldest.value);
  }
  imageStatus.set(url, entry);
}

function retainImage(url: string, image: HTMLImageElement): void {
  retainedImages.delete(url);
  retainedImages.set(url, image);
  if (retainedImages.size <= MAX_RETAINED_IMAGES) return;

  const oldestUrl = retainedImages.keys().next().value;
  if (oldestUrl !== undefined) retainedImages.delete(oldestUrl);
}

export function getImageLoadStatus(url: string): ImageLoadStatus | undefined {
  const entry = imageStatus.get(url);
  if (!entry) return undefined;
  if (entry.expiresAt !== null && Date.now() >= entry.expiresAt) {
    imageStatus.delete(url);
    return undefined;
  }
  imageStatus.delete(url);
  imageStatus.set(url, entry);
  return entry.status;
}

export function markImageLoaded(url: string): void {
  setStatusEntry(url, { status: "ok", expiresAt: null });
  retainedImages.delete(url);
}

export function markImageLoadFailed(url: string): void {
  setStatusEntry(url, { status: "error", expiresAt: Date.now() + IMAGE_ERROR_TTL_MS });
  retainedImages.delete(url);
}

export function resetImageLoadCache(): void {
  globalGeneration += 1;
  clientGenerations.clear();
  imageStatus.clear();
  retainedImages.clear();
}

export function clearImageLoadCacheForClient(clientId: string): void {
  clientGenerations.set(clientId, getClientGeneration(clientId) + 1);
  for (const url of [...imageStatus.keys()]) {
    if (extractUrlClientId(url) === clientId) imageStatus.delete(url);
  }
  for (const url of [...retainedImages.keys()]) {
    if (extractUrlClientId(url) === clientId) retainedImages.delete(url);
  }
}

export function getRetainedImageCountForTests(): number {
  return retainedImages.size;
}

registerActiveWorkspaceResetter("image-load-cache", () => {
  resetImageLoadCache();
});

export function preloadImage(url: string): void {
  const status = getImageLoadStatus(url);
  if (!url || status === "ok" || status === "loading" || status === "error") return;
  if (typeof Image === "undefined") return;

  const startGlobal = globalGeneration;
  const clientId = extractUrlClientId(url);
  const startClient = clientId ? getClientGeneration(clientId) : 0;

  setStatusEntry(url, { status: "loading", expiresAt: null });
  const image = new Image();
  image.decoding = "async";
  retainImage(url, image);
  const isCurrent = () =>
    globalGeneration === startGlobal
    && (!clientId || getClientGeneration(clientId) === startClient);
  image.onload = () => {
    if (!isCurrent()) return;
    markImageLoaded(url);
  };
  image.onerror = () => {
    if (!isCurrent()) return;
    markImageLoadFailed(url);
  };
  image.src = url;
}
