export const TRACKER_AUDIO_MIME_TYPE = "audio/x-tracker";

const trackerAudioExtensions = new Set([
  "669",
  "amf",
  "ams",
  "dbm",
  "digi",
  "dmf",
  "dsm",
  "far",
  "gdm",
  "it",
  "j2b",
  "mdl",
  "med",
  "mod",
  "mo3",
  "mt2",
  "mtm",
  "mptm",
  "okt",
  "plm",
  "psm",
  "ptm",
  "s3m",
  "stm",
  "ult",
  "umx",
  "wow",
  "xm",
]);

const trackerAudioMimeTypes = new Set([
  "audio/it",
  "audio/mod",
  "audio/s3m",
  "audio/x-it",
  "audio/x-mod",
  "audio/x-mptm",
  "audio/x-s3m",
  TRACKER_AUDIO_MIME_TYPE,
  "audio/x-xm",
  "audio/xm",
  "application/x-mod",
  "application/x-openmpt-module",
]);

export function normalizedMimeType(mimeType: string | null | undefined): string | null {
  const [type] = mimeType?.toLowerCase().split(";") ?? [];
  const normalized = type?.trim();
  return normalized ? normalized : null;
}

export function fileExtension(filename: string): string | null {
  const basename = filename.split(/[\\/]/).pop() ?? filename;
  const index = basename.lastIndexOf(".");
  if (index < 0 || index === basename.length - 1) return null;
  return basename.slice(index + 1).toLowerCase();
}

export function isTrackerAudioFilename(filename: string): boolean {
  const extension = fileExtension(filename);
  return extension ? trackerAudioExtensions.has(extension) : false;
}

export function isTrackerAudioMimeType(mimeType: string | null | undefined): boolean {
  const normalizedMime = normalizedMimeType(mimeType);
  return normalizedMime ? trackerAudioMimeTypes.has(normalizedMime) : false;
}

export function isTrackerAudio(filename: string, mimeType: string | null | undefined): boolean {
  return isTrackerAudioMimeType(mimeType) || isTrackerAudioFilename(filename);
}
