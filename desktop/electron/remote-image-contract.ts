// Structured-clone contract for the single-job image utility process.
export const MAX_REMOTE_IMAGE_BYTES = 16 * 1024 * 1024;
export const MAX_EMOTICON_BYTES = 8 * 1024 * 1024;
export const MAX_CLIPBOARD_IMAGE_BYTES = 64 * 1024 * 1024;
export const MAX_REMOTE_IMAGE_PIXELS = 25_000_000;
export const MAX_URL_PREVIEW_THUMBNAIL_OUTPUT_BYTES = 192 * 1024;
export type RemoteImageJob =
  | { kind: "animated" }
  | { kind: "avatar"; size: number }
  | { kind: "clipboard" }
  | { kind: "thumbnail"; width: number; height: number; method: "crop" | "scale" }
  | { kind: "url-preview-thumbnail" };

export const REMOTE_IMAGE_ERROR_MESSAGES = {
  input_too_large: "Image exceeds byte limit",
  unsupported_image: "Unsupported image",
  unsupported_format: "Unsupported image format or dimensions",
  clipboard_png_too_large: "Clipboard image exceeds byte limit when encoded as PNG",
  output_too_large: "Processed image exceeds byte limit",
  invalid_dimensions: "Invalid image dimensions",
  decode_failed: "Image decode failed",
  queue_full: "Image processing queue is full",
  worker_timeout: "Image processing timed out",
  worker_exited: "Image processor exited",
  worker_failed: "Image processing failed",
} as const;

export type RemoteImageErrorCode = keyof typeof REMOTE_IMAGE_ERROR_MESSAGES;

export class RemoteImageError extends Error {
  readonly code: RemoteImageErrorCode;

  constructor(code: RemoteImageErrorCode, message?: string) {
    super(message ?? REMOTE_IMAGE_ERROR_MESSAGES[code]);
    this.name = "RemoteImageError";
    this.code = code;
  }
}

export function isRemoteImageErrorCode(value: unknown): value is RemoteImageErrorCode {
  return typeof value === "string"
    && Object.prototype.hasOwnProperty.call(REMOTE_IMAGE_ERROR_MESSAGES, value);
}

export function isRemoteImageError(value: unknown): value is RemoteImageError {
  if (value instanceof RemoteImageError) return true;
  return (
    value instanceof Error
    && value.name === "RemoteImageError"
    && isRemoteImageErrorCode((value as { code?: unknown }).code)
  );
}

export interface ClipboardImageResult {
  animatedFrameOnly: boolean;
}

export interface ProcessedClipboardImage extends ClipboardImageResult {
  png: Buffer;
}

export interface WireProcessedClipboardImage extends ClipboardImageResult {
  png: Buffer | Uint8Array;
}

export type RemoteImageWorkerResponse =
  | { ok: true; result: Buffer | Uint8Array | boolean | WireProcessedClipboardImage }
  | { ok: false; code: RemoteImageErrorCode; message: string };

export function decodeBoundedBase64(
  data: unknown,
  maxBytes: number,
  errorMessage = "Image exceeds byte limit",
): Buffer {
  if (typeof data !== "string" || data.length > 4 * Math.ceil(maxBytes / 3)) {
    throw new Error(errorMessage);
  }
  const bytes = Buffer.from(data, "base64");
  if (bytes.length > maxBytes) throw new Error(errorMessage);
  return bytes;
}

export function decodeRemoteImageBase64(data: string): Buffer {
  return decodeBoundedBase64(data, MAX_REMOTE_IMAGE_BYTES, "Image exceeds byte limit");
}
