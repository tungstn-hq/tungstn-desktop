// Shared with the renderer so the file chip, save suggestion and native prompt agree.
// Must remain browser-pure (no Node or Electron imports).

const DOWNLOAD_FILENAME_MAX_LENGTH = 180;
const DOWNLOAD_FILENAME_EXTENSION_MAX_LENGTH = 32;
const WINDOWS_RESERVED_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

function truncateUtf16Safe(value: string, maxLength: number): string {
  if (maxLength <= 0) return "";
  if (value.length <= maxLength) return value;
  let end = maxLength;
  const lastCode = value.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return value.slice(0, end);
}

function truncateDownloadFilename(value: string): string {
  if (value.length <= DOWNLOAD_FILENAME_MAX_LENGTH) return value;

  const extensionStart = value.lastIndexOf(".");
  if (extensionStart > 0) {
    const extension = value.slice(extensionStart);
    if (
      extension.length <= DOWNLOAD_FILENAME_EXTENSION_MAX_LENGTH
      && extension.length < DOWNLOAD_FILENAME_MAX_LENGTH
    ) {
      const stem = truncateUtf16Safe(
        value.slice(0, extensionStart),
        DOWNLOAD_FILENAME_MAX_LENGTH - extension.length,
      );
      const combined = `${stem}${extension}`.replace(/^[\s.]+|[\s.]+$/g, "");
      return combined || "attachment";
    }
  }

  return truncateUtf16Safe(value, DOWNLOAD_FILENAME_MAX_LENGTH)
    .replace(/^[\s.]+|[\s.]+$/g, "") || "attachment";
}

export function sanitizeDownloadFilename(value: unknown): string {
  if (typeof value !== "string") return "attachment";

  let cleaned = value
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200d\ufeff\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/[/\\<>:"|?*]/g, "_")
    .replace(/\s+/g, " ")
    .replace(/^[\s.]+|[\s.]+$/g, "");

  if (!cleaned) return "attachment";

  const firstDot = cleaned.indexOf(".");
  const rawStem = firstDot >= 0 ? cleaned.slice(0, firstDot) : cleaned;
  const stem = rawStem.replace(/ +$/, "");
  if (WINDOWS_RESERVED_NAME_RE.test(stem)) {
    cleaned = `_${cleaned}`;
  }

  return truncateDownloadFilename(cleaned);
}

export function downloadFilenameExtension(filename: string): string {
  const name = filename.replace(/[. ]+$/, "");
  const dot = name.lastIndexOf(".");
  return dot < 0 ? "" : name.slice(dot);
}

const openableExtensions = new Set([
  ".aac", ".avif", ".bmp", ".csv", ".flac", ".gif", ".jpeg", ".jpg", ".json", ".m4a",
  ".mkv", ".mov", ".mp3", ".mp4", ".ogg", ".opus", ".pdf", ".png", ".tif", ".tiff",
  ".txt", ".wav", ".webm", ".webp",
]);

export function revealDownloadOnly(filename: string): boolean {
  const extension = downloadFilenameExtension(filename).toLowerCase();
  return !openableExtensions.has(extension) || !filename.toLowerCase().endsWith(extension);
}
