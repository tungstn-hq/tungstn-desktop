import * as electron from "electron";
import {
  isRemoteImageError,
  MAX_CLIPBOARD_IMAGE_BYTES,
  REMOTE_IMAGE_ERROR_MESSAGES,
  RemoteImageError,
  type ClipboardImageResult,
  type ProcessedClipboardImage,
} from "./remote-image-contract";
import { runRemoteImage } from "./remote-image-service";

export interface WriteSanitizedClipboardImageOptions {
  beforeWrite?: () => void;
}

export async function writeSanitizedClipboardImage(
  bytes: Buffer,
  options?: WriteSanitizedClipboardImageOptions,
): Promise<ClipboardImageResult> {
  if (bytes.length === 0 || bytes.length > MAX_CLIPBOARD_IMAGE_BYTES) {
    throw new RemoteImageError(
      "input_too_large",
      `[input_too_large] ${REMOTE_IMAGE_ERROR_MESSAGES.input_too_large}`,
    );
  }
  let processed: ProcessedClipboardImage;
  try {
    processed = await runRemoteImage({ kind: "clipboard" }, bytes);
  } catch (error) {
    if (isRemoteImageError(error)) {
      const message = REMOTE_IMAGE_ERROR_MESSAGES[error.code];
      throw new RemoteImageError(error.code, `[${error.code}] ${message}`);
    }
    throw new RemoteImageError(
      "worker_failed",
      `[worker_failed] ${REMOTE_IMAGE_ERROR_MESSAGES.worker_failed}`,
    );
  }
  if (!processed || !(processed.png instanceof Uint8Array) || processed.png.length === 0) {
    throw new RemoteImageError(
      "decode_failed",
      "[decode_failed] Could not decode image for clipboard",
    );
  }
  if (typeof processed.animatedFrameOnly !== "boolean") {
    throw new RemoteImageError(
      "worker_failed",
      `[worker_failed] ${REMOTE_IMAGE_ERROR_MESSAGES.worker_failed}`,
    );
  }
  const { png, animatedFrameOnly } = processed;
  const pngView: Uint8Array<ArrayBuffer> = png.buffer instanceof ArrayBuffer
    ? new Uint8Array(png.buffer, png.byteOffset, png.byteLength)
    : new Uint8Array(png);
  const blob = new Blob([pngView], { type: "image/png" });
  options?.beforeWrite?.();
  await electron.clipboard.write([new electron.ClipboardItem({ "image/png": blob })]);
  return { animatedFrameOnly };
}
