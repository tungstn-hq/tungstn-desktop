import {
  fileExtension,
  normalizedMimeType,
} from "../../model/media-classification";

export type ImageTypeLabel = "GIF" | "WEBP";

const nativeAudioMimeByExtension = new Map<string, string>([
  ["aac", "audio/aac"],
  ["flac", "audio/flac"],
  ["m4a", "audio/mp4"],
  ["mp3", "audio/mpeg"],
  ["oga", "audio/ogg"],
  ["ogg", "audio/ogg"],
  ["opus", "audio/ogg; codecs=opus"],
  ["wav", "audio/wav"],
  ["weba", "audio/webm"],
  ["webm", "audio/webm"],
]);

const KNOWN_STATIC_IMAGE_MIME_TYPES = new Set([
  "image/bmp",
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/svg+xml",
  "image/tiff",
]);

function isImplicitAnimatedImageMimeType(mimeType: string | null | undefined): boolean {
  const normalized = normalizedMimeType(mimeType);
  return normalized === "image/gif" || normalized === "image/apng";
}

export function mayUnknownMediaAnimate(mimeType?: string | null): boolean {
  const normalized = normalizedMimeType(mimeType);
  if (!normalized) return true;
  return !KNOWN_STATIC_IMAGE_MIME_TYPES.has(normalized);
}

export function getRemoteImageType(url: string): ImageTypeLabel | null {
  try {
    const parsed = new URL(url);
    const path = parsed.pathname.toLowerCase();
    if (path.endsWith(".gif")) return "GIF";
    if (path.endsWith(".webp")) return "WEBP";
  } catch {
    return null;
  }

  return null;
}

export function isSendQueueLocalMediaUrl(url: string): boolean {
  return url.startsWith("mxc://send-queue.localhost/");
}

export function getImageTypeLabel(url: string, mimeType?: string | null): ImageTypeLabel | null {
  const normalized = normalizedMimeType(mimeType);
  if (normalized === "image/gif") return "GIF";
  if (normalized === "image/webp") return "WEBP";
  return getRemoteImageType(url);
}

function looksAnimatedFromUrl(url: string): boolean {
  return getRemoteImageType(url) !== null;
}

export function shouldTreatImageAsAnimated({
  isAnimated,
  mimeType,
  url,
}: {
  isAnimated?: boolean | null;
  mimeType?: string | null;
  url: string;
}): boolean {
  if (isAnimated != null) return isAnimated;
  if (isImplicitAnimatedImageMimeType(mimeType)) return true;
  return !normalizedMimeType(mimeType) && looksAnimatedFromUrl(url);
}

export function mayThumbnailAnimate({
  mimeType,
  url,
}: {
  mimeType?: string | null;
  url: string;
}): boolean {
  if (isImplicitAnimatedImageMimeType(mimeType)) return true;
  return !normalizedMimeType(mimeType) && looksAnimatedFromUrl(url);
}

export function canNativeAudioPlay(body: string, mimeType: string | null | undefined): boolean {
  if (typeof document === "undefined") return false;
  const audio = document.createElement("audio");
  if (typeof audio.canPlayType !== "function") return false;

  const candidates = new Set<string>();
  const normalizedMime = normalizedMimeType(mimeType);
  if (normalizedMime?.startsWith("audio/")) candidates.add(normalizedMime);
  const extension = fileExtension(body);
  const extensionMime = extension ? nativeAudioMimeByExtension.get(extension) : null;
  if (extensionMime) candidates.add(extensionMime);

  for (const candidate of candidates) {
    if (audio.canPlayType(candidate)) return true;
  }
  return false;
}
