// Structured-clone contract for the single-job image utility process.
export const MAX_REMOTE_IMAGE_BYTES = 16 * 1024 * 1024;
export const MAX_CLIPBOARD_IMAGE_BYTES = 64 * 1024 * 1024;
export const MAX_REMOTE_IMAGE_PIXELS = 25_000_000;
export const MAX_URL_PREVIEW_THUMBNAIL_OUTPUT_BYTES = 192 * 1024;
export type RemoteImageJob =
  | { kind: "animated" }
  | { kind: "avatar"; size: number }
  | { kind: "clipboard" }
  | { kind: "thumbnail"; width: number; height: number; method: "crop" | "scale" }
  | { kind: "url-preview-thumbnail" };

export function decodeRemoteImageBase64(data: string): Buffer {
  if (typeof data !== "string" || data.length > 4 * Math.ceil(MAX_REMOTE_IMAGE_BYTES / 3)) {
    throw new Error("Image exceeds byte limit");
  }
  const bytes = Buffer.from(data, "base64");
  if (bytes.length > MAX_REMOTE_IMAGE_BYTES) throw new Error("Image exceeds byte limit");
  return bytes;
}
