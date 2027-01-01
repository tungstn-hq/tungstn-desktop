export const MAX_CLIPBOARD_IMAGE_BYTES = 64 * 1024 * 1024;

const CLIPBOARD_IMAGE_ERROR_MESSAGES = {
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

export type ClipboardImageErrorCode = keyof typeof CLIPBOARD_IMAGE_ERROR_MESSAGES;

export class ClipboardImageError extends Error {
  readonly code: ClipboardImageErrorCode;

  constructor(code: ClipboardImageErrorCode, message?: string) {
    super(message ?? CLIPBOARD_IMAGE_ERROR_MESSAGES[code]);
    this.name = "ClipboardImageError";
    this.code = code;
  }
}

export function isClipboardImageError(value: unknown): value is ClipboardImageError {
  return value instanceof ClipboardImageError;
}

const IPC_REMOTE_IMAGE_CODE_RE = /(?:^|:\s*)\[([a-z_]+)\](?:\s|$)/;

function isClipboardImageErrorCode(value: string): value is ClipboardImageErrorCode {
  return Object.prototype.hasOwnProperty.call(CLIPBOARD_IMAGE_ERROR_MESSAGES, value);
}

export function normalizeElectronClipboardImageError(error: unknown): Error {
  if (error instanceof ClipboardImageError) return error;
  if (error instanceof Error) {
    const tagged = IPC_REMOTE_IMAGE_CODE_RE.exec(error.message);
    if (tagged?.[1] && isClipboardImageErrorCode(tagged[1])) {
      return new ClipboardImageError(tagged[1]);
    }
    if (error.message.includes("Clipboard image must be a non-empty bounded byte buffer")) {
      return new ClipboardImageError(
        "input_too_large",
        "Clipboard image must be a non-empty bounded byte buffer",
      );
    }
    return error;
  }
  return new Error("Could not copy image to the clipboard.");
}
