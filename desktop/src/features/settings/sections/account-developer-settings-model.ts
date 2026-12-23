import type { SearchIndexJobState, SearchIndexStatus } from "@/core/types";

type Translate = (key: string, options: { defaultValue: string }) => string;

export function formatBytes(bytes: number): string {
  if (bytes === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  const index = Math.floor(Math.log(bytes) / Math.log(1024));
  return `${(bytes / Math.pow(1024, index)).toFixed(1)} ${units[index]}`;
}

export function formatTimestamp(timestamp: number | null): string | null {
  if (timestamp === null) return null;
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return null;
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}

export function searchJobIsCancelable(
  state: SearchIndexJobState | undefined,
): boolean {
  return state === "queued" || state === "running";
}

export function getSearchIndexActivity(status: SearchIndexStatus): "indexing" | "paused" | "idle" {
  const rebuildRunning = searchJobIsCancelable(status.rebuildJob?.state);
  const crawlerActive = status.crawlerRunning && status.currentRoomId !== null;
  if (crawlerActive || rebuildRunning) return "indexing";
  if (status.pendingCheckpoints > 0 || status.requestLimitedRooms > 0) return "paused";
  return "idle";
}

export function formatSearchJobState(
  t: Translate,
  state: SearchIndexJobState,
): string {
  switch (state) {
    case "queued":
      return t("settings.account.developer.searchIndex.jobState.queued", { defaultValue: "Queued" });
    case "running":
      return t("settings.account.developer.searchIndex.jobState.running", { defaultValue: "Running" });
    case "completed":
      return t("settings.account.developer.searchIndex.jobState.completed", { defaultValue: "Completed" });
    case "failed":
      return t("settings.account.developer.searchIndex.jobState.failed", { defaultValue: "Failed" });
    case "cancelled":
      return t("settings.account.developer.searchIndex.jobState.cancelled", { defaultValue: "Cancelled" });
  }
}
