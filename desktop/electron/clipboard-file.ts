import * as electron from "electron";
import path from "path";
import { pathToFileURL } from "url";

const CLIPBOARD_FORMAT_TEXT_URI_LIST =
  'electron application/osclipboard;format="text/uri-list"';
const CLIPBOARD_FORMAT_GNOME_COPIED_FILES =
  'electron application/osclipboard;format="x-special/gnome-copied-files"';
const CLIPBOARD_FORMAT_MACOS_FILE_URL =
  'electron application/osclipboard;format="public.file-url"';
const CLIPBOARD_FORMAT_WIN32_FILENAME_W =
  'electron application/osclipboard;format="FileNameW"';

const textEncoder = new TextEncoder();

function toBlob(bytes: Uint8Array, type?: string): Blob {
  const view: Uint8Array<ArrayBuffer> = bytes.buffer instanceof ArrayBuffer
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : new Uint8Array(bytes);
  return type === undefined ? new Blob([view]) : new Blob([view], { type });
}

function utf8(text: string): Uint8Array<ArrayBuffer> {
  return textEncoder.encode(text);
}

export function buildClipboardFileEntries(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): Record<string, Blob> {
  if (typeof filePath !== "string" || filePath.length === 0 || filePath.includes("\0")) {
    throw new Error("Invalid clipboard file path");
  }
  const isAbsolute = platform === "win32"
    ? path.win32.isAbsolute(filePath)
    : path.posix.isAbsolute(filePath);
  if (!isAbsolute) {
    throw new Error("Clipboard file path must be absolute");
  }

  switch (platform) {
    case "linux": {
      const fileUri = pathToFileURL(filePath, { windows: false }).toString();
      return {
        [CLIPBOARD_FORMAT_TEXT_URI_LIST]: toBlob(utf8(`${fileUri}\r\n`), "text/uri-list"),
        [CLIPBOARD_FORMAT_GNOME_COPIED_FILES]: toBlob(utf8(`copy\n${fileUri}`), "text/plain"),
      };
    }
    case "darwin": {
      const fileUri = pathToFileURL(filePath, { windows: false }).toString();
      return {
        [CLIPBOARD_FORMAT_MACOS_FILE_URL]: toBlob(utf8(fileUri), "text/plain"),
      };
    }
    case "win32": {
      const utf16leBuffer = Buffer.from(`${filePath}\0\0`, "utf16le");
      return {
        [CLIPBOARD_FORMAT_WIN32_FILENAME_W]: toBlob(utf16leBuffer),
      };
    }
    default:
      throw new Error(
        "[unsupported_platform] Copying files to the clipboard is not supported on this platform.",
      );
  }
}

export async function writeClipboardFileReference(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  const entries = buildClipboardFileEntries(filePath, platform);
  await electron.clipboard.write([new electron.ClipboardItem(entries)]);
}
