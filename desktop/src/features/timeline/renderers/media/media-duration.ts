export function formatDurationSeconds(seconds: number | null | undefined): string | null {
  if (!Number.isFinite(seconds ?? Number.NaN) || seconds == null || seconds < 0) {
    return null;
  }
  const rounded = Math.floor(seconds);
  const minutes = Math.floor(rounded / 60);
  const remainingSeconds = rounded % 60;
  return `${minutes}:${remainingSeconds.toString().padStart(2, "0")}`;
}
