import type { TimelineEventData } from "@/core/types";
import { writeClipboardText } from "@/lib/clipboard";

export function getTimelineEventJsonCopySource(event: TimelineEventData) {
  return event.raw_json ?? event;
}

export function formatTimelineEventJsonForClipboard(event: TimelineEventData): string {
  return JSON.stringify(getTimelineEventJsonCopySource(event), null, 2);
}

export function copyTimelineEventJsonToClipboard(
  event: TimelineEventData,
): Promise<void> {
  return writeClipboardText(formatTimelineEventJsonForClipboard(event));
}
