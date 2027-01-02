import type { TimelineEventData } from "@/core/types";
import { writeClipboardText } from "@/lib/clipboard";

export function getTimelineEventJsonCopySource(
  event: TimelineEventData,
  rawJson?: unknown,
) {
  return rawJson ?? event;
}

export function formatTimelineEventJsonForClipboard(
  event: TimelineEventData,
  rawJson?: unknown,
): string {
  return JSON.stringify(getTimelineEventJsonCopySource(event, rawJson), null, 2);
}

export function copyTimelineEventJsonToClipboard(
  event: TimelineEventData,
  rawJson?: unknown,
): Promise<void> {
  return writeClipboardText(formatTimelineEventJsonForClipboard(event, rawJson));
}
