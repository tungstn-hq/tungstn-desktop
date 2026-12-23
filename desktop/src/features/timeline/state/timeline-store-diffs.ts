import type { TimelineDiff, TimelineEventData, TimelineItemData } from "@/core/types";
import { applyTimelineDiffBatch, detectPureItemPrepend } from "./timeline-state-ops";
import type { RoomTimeline } from "./timeline-room-state";
import {
  stageTimelineSkeletonRangeResolution,
  type TimelineWindowState,
} from "./timeline-window-controller";

export function stageHistoricalPrependSkeletonResolution(params: {
  roomId: string;
  timeline: RoomTimeline;
  diffs: TimelineDiff[];
  previousItemsById: Map<string, TimelineItemData>;
  previousEventsById: Map<string, TimelineEventData>;
}): TimelineWindowState | null {
  const range = Array.from(params.timeline.window.skeletonRanges.values()).find((candidate) => (
    candidate.direction === "before"
  ));
  if (!range) return null;

  const previewItems = applyTimelineDiffBatch({
    roomId: params.roomId,
    diffs: params.diffs,
    items: params.timeline.items,
    previousItemsById: params.previousItemsById,
    previousEventsById: params.previousEventsById,
    prependChunkSize: Number.MAX_SAFE_INTEGER,
    clearQueuedPrepends: () => undefined,
    queuePrepend: () => undefined,
  });
  const prependCount = detectPureItemPrepend(params.timeline.items, previewItems);
  if (prependCount === null || prependCount === 0) return null;

  return {
    ...stageTimelineSkeletonRangeResolution(
      params.timeline.window,
      range.id,
      previewItems.slice(0, prependCount),
    ),
    mutationMode: "scrollbar-held",
  };
}
