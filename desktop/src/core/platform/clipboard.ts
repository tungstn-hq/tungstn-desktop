import { getElectronApi } from "./electron-api";

export async function writeClipboardText(text: string): Promise<void> {
  const electronApi = getElectronApi();

  try {
    if (typeof electronApi?.writeClipboardText === "function") {
      await electronApi.writeClipboardText(text);
      return;
    }
  } catch {
    // Fall through to browser clipboard support for mock/browser mode.
  }

  try {
    await navigator.clipboard.writeText(text);
    return;
  } catch {
    // Fall through to the legacy browser command.
  }

  const activeElement = document.activeElement;
  const input = activeElement instanceof HTMLInputElement || activeElement instanceof HTMLTextAreaElement
    ? activeElement : null;
  const inputSelection = input && input.selectionStart !== null && input.selectionEnd !== null
    ? { start: input.selectionStart, end: input.selectionEnd, direction: input.selectionDirection } : null;
  const selection = document.getSelection();
  const ranges = selection ? Array.from({ length: selection.rangeCount }, (_, index) => selection.getRangeAt(index).cloneRange()) : [];
  const anchor = selection?.anchorNode;
  const focus = selection?.focusNode;
  const anchorOffset = selection?.anchorOffset ?? 0;
  const focusOffset = selection?.focusOffset ?? 0;
  const textArea = document.createElement("textarea");
  try {
    textArea.value = text;
    textArea.setAttribute("readonly", "true");
    textArea.style.position = "fixed";
    textArea.style.left = "-9999px";
    document.body.appendChild(textArea);
    textArea.select();
    if (typeof document.execCommand !== "function" || document.execCommand("copy") !== true) {
      throw new Error("Copy command failed");
    }
  } catch {
    // Do not expose backend errors: they may contain the copied recovery key.
    throw new Error("Could not copy text to the clipboard.");
  } finally {
    textArea.remove();
    // Focus handlers may remove the old editor while restoring it.
    try {
      if (activeElement instanceof HTMLElement && activeElement.isConnected) {
        activeElement.focus({ preventScroll: true });
      }
      if (selection) {
        selection.removeAllRanges();
        for (const range of ranges) {
          if (range.startContainer.isConnected && range.endContainer.isConnected) selection.addRange(range);
        }
        if (anchor?.isConnected && focus?.isConnected && ranges.length === 1) {
          selection.setBaseAndExtent(anchor, anchorOffset, focus, focusOffset);
        }
      }
      if (input?.isConnected && inputSelection) {
        input.setSelectionRange(inputSelection.start, inputSelection.end, inputSelection.direction ?? undefined);
      }
    } catch {
      // A detached or changed selection cannot be restored; the copy outcome stands.
    }
  }
}

async function toPngBlob(bytes: Uint8Array, mimeType?: string): Promise<Blob> {
  const normalized = mimeType?.split(";")[0]?.trim().toLowerCase();
  const blobPart: Uint8Array<ArrayBuffer> = bytes.buffer instanceof ArrayBuffer
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : new Uint8Array(bytes);
  const sourceBlob = new Blob([blobPart], { type: normalized || "application/octet-stream" });
  if (normalized === "image/png") return sourceBlob;

  if (typeof createImageBitmap === "function") {
    const bitmap = await createImageBitmap(sourceBlob);
    try {
      const canvas = document.createElement("canvas");
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const context = canvas.getContext("2d");
      if (!context) throw new Error("Canvas context unavailable");
      context.drawImage(bitmap, 0, 0);
      const encoded = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
      if (!encoded) throw new Error("PNG encoding failed");
      return encoded;
    } finally {
      bitmap.close();
    }
  }

  throw new Error("PNG conversion unavailable");
}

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

function normalizeElectronClipboardImageError(error: unknown): Error {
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

export async function writeClipboardImage(
  bytes: Uint8Array,
  mimeType?: string,
): Promise<void> {
  if (bytes.byteLength === 0) {
    throw new Error("Could not copy image to the clipboard.");
  }

  const electronApi = getElectronApi();
  if (typeof electronApi?.writeClipboardImage === "function") {
    try {
      await electronApi.writeClipboardImage(bytes);
      return;
    } catch (error) {
      throw normalizeElectronClipboardImageError(error);
    }
  }

  try {
    if (
      typeof navigator !== "undefined"
      && typeof navigator.clipboard?.write === "function"
      && typeof ClipboardItem !== "undefined"
    ) {
      const pngBlob = await toPngBlob(bytes, mimeType);
      await navigator.clipboard.write([new ClipboardItem({ "image/png": pngBlob })]);
      return;
    }
  } catch {
    // Handled uniformly below.
  }

  throw new Error("Could not copy image to the clipboard.");
}
