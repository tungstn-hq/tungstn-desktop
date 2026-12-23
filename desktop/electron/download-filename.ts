// Shared with the renderer so the file chip, save suggestion and native prompt agree.
export function sanitizeDownloadFilename(value: unknown): string {
  if (typeof value !== "string") return "attachment";
  return value.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200d\ufeff\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/[/\\]/g, "_").replace(/\s+/g, " ").trim() || "attachment";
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
