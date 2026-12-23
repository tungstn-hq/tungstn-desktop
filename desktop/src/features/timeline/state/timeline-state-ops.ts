import type { TimelineDiff, TimelineEventData, TimelineItemData } from "@/core/types";
import { reuseExistingTimelineItem } from "@/features/timeline/model/timeline-equality";
import {
  localEchoHasRemoteReplacement,
  remoteEchoReplacementIds,
} from "@/features/timeline/model/timeline-local-echo-identity";
import { normalizeTimelineItem, timelineItemId } from "@/features/timeline/model/timeline-normalize";

export function detectPureItemPrepend(current: TimelineItemData[], next: TimelineItemData[]): number | null {
  if (next.length <= current.length) return null;
  const overlap = current.length;
  const tailStart = next.length - overlap;
  for (let i = 0; i < overlap; i++) {
    if (timelineItemId(next[tailStart + i]!) !== timelineItemId(current[i]!)) return null;
  }
  return tailStart;
}

function dropLocalEchoesWithRemoteEcho(items: TimelineItemData[]): TimelineItemData[] {
  const remoteIds = remoteEchoReplacementIds(items);
  if (remoteIds.size === 0) return items;

  return items.filter((item) => {
    if (item.type !== "Event") return true;
    if (item.event.is_remote) return true;
    return !localEchoHasRemoteReplacement(item.event, remoteIds);
  });
}

export function applyTimelineDiffBatch({
  roomId,
  diffs,
  items,
  previousItemsById,
  previousEventsById,
  prependChunkSize = Infinity,
  clearQueuedPrepends,
  queuePrepend,
}: {
  roomId: string;
  diffs: TimelineDiff[];
  items: TimelineItemData[];
  previousItemsById: Map<string, TimelineItemData>;
  previousEventsById: Map<string, TimelineEventData>;
  prependChunkSize?: number;
  clearQueuedPrepends?: (roomId: string) => void;
  queuePrepend?: (roomId: string, older: TimelineItemData[]) => void;
}) {
  let nextItems = [...items];
  const reuseItem = (value: TimelineItemData) =>
    reuseExistingTimelineItem(previousItemsById, previousEventsById, normalizeTimelineItem(value));

  for (const diff of diffs) {
    switch (diff.op) {
      case "Append":
        nextItems = [
          ...nextItems,
          ...diff.values.map(reuseItem),
        ];
        break;
      case "Clear":
        nextItems = [];
        break;
      case "Insert":
        nextItems = [
          ...nextItems.slice(0, diff.index),
          reuseItem(diff.value),
          ...nextItems.slice(diff.index),
        ];
        break;
      case "Set":
        if (diff.index < nextItems.length) {
          nextItems = [
            ...nextItems.slice(0, diff.index),
            reuseItem(diff.value),
            ...nextItems.slice(diff.index + 1),
          ];
        }
        break;
      case "Remove":
        if (diff.index < nextItems.length) {
          nextItems = [...nextItems.slice(0, diff.index), ...nextItems.slice(diff.index + 1)];
        }
        break;
      case "PushBack":
        nextItems = [...nextItems, reuseItem(diff.value)];
        break;
      case "PushFront":
        nextItems = [reuseItem(diff.value), ...nextItems];
        break;
      case "PopBack":
        nextItems = nextItems.slice(0, -1);
        break;
      case "PopFront":
        nextItems = nextItems.slice(1);
        break;
      case "Truncate":
        nextItems = nextItems.slice(0, diff.length);
        break;
      case "Reset": {
        clearQueuedPrepends?.(roomId);
        const normalizedValues = dropLocalEchoesWithRemoteEcho(diff.values.map(normalizeTimelineItem));
        const prependCount = detectPureItemPrepend(nextItems, normalizedValues);
        if (queuePrepend && prependCount !== null) {
          const prepended = normalizedValues
            .slice(0, prependCount)
            .map(reuseItem);
          if (prepended.length > prependChunkSize) {
            const immediate = prepended.slice(-prependChunkSize);
            const queued = prepended.slice(0, -prependChunkSize);
            nextItems = [...immediate, ...nextItems];
            queuePrepend(roomId, queued);
          } else {
            nextItems = [...prepended, ...nextItems];
          }
        } else {
          nextItems = normalizedValues.map(reuseItem);
        }
        break;
      }
    }
  }

  return nextItems;
}
