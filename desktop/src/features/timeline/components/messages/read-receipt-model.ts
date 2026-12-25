import type { TimelineReadReceiptEntry } from "@/core/types";
import { formatTimelineTimestamp } from "../../model/timeline-format";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

const RELATIVE_UNITS = [
  [365 * DAY_MS, "year"],
  [30 * DAY_MS, "month"],
  [DAY_MS, "day"],
  [HOUR_MS, "hour"],
  [MINUTE_MS, "minute"],
] as const;

export function readerDisplayName(entry: TimelineReadReceiptEntry): string {
  return entry.displayName?.trim() || entry.userId;
}

export function isolateBidi(text: string): string {
  return `\u2068${text}\u2069`;
}

export function isEligibleReader(
  entry: TimelineReadReceiptEntry,
  selfUserId: string | null,
  senderId: string,
  ignoredUserIds: ReadonlySet<string>,
): boolean {
  if (selfUserId && entry.userId === selfUserId) return false;
  if (entry.userId === senderId) return false;
  if (ignoredUserIds.has(entry.userId)) return false;
  return true;
}

export function mergeUniqueReaders(
  existing: readonly TimelineReadReceiptEntry[],
  incoming: readonly TimelineReadReceiptEntry[],
): TimelineReadReceiptEntry[] {
  if (existing.length === 0) return [...incoming];
  const seen = new Set(existing.map((entry) => entry.userId));
  const merged = [...existing];
  for (const entry of incoming) {
    if (seen.has(entry.userId)) continue;
    seen.add(entry.userId);
    merged.push(entry);
  }
  return merged;
}

export function formatRelativeReadTime(
  timestampMs: number | null | undefined,
  formatter: Intl.RelativeTimeFormat,
  now: number,
): string | null {
  if (timestampMs == null || !Number.isFinite(timestampMs)) return null;
  if (!formatTimelineTimestamp(timestampMs)) return null;
  const elapsed = Math.max(0, now - timestampMs);
  for (const [step, unit] of RELATIVE_UNITS) {
    if (elapsed >= step) {
      const value = Math.floor(elapsed / step);
      return formatter.format(-value, unit);
    }
  }
  return formatter.format(0, "second");
}
