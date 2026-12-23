import type { TimelinePaginationReason } from "@/core/types";
import { timelineItemId } from "@/features/timeline/model/timeline-normalize";
import {
  createSkeletonRange,
  type TimelineSkeletonRange,
  type TimelineSkeletonRangeDirection,
  type TimelineSkeletonRangeReason,
} from "../components/messages/skeleton-range";
import { CHAT_SKELETON } from "../components/messages/message-list.constants";
import { getRecentTimelineSkeletonHeightProfile } from "../components/messages/timeline-height-estimator";
import {
  createTimelineWindowState,
  insertTimelineSkeletonRange,
  type TimelineSkeletonRangePlacement,
  type TimelineWindowState,
} from "./timeline-window-controller";
import type { RoomTimeline } from "./timeline-room-state";

export const TIMELINE_INTERACTIVE_PAGE_SIZE = 20;

export function skeletonTimerKey(timelineKey: string, rangeId: string): string {
  return `${timelineKey}:${rangeId}`;
}

export function skeletonRangeId(
  timelineKey: string,
  direction: TimelineSkeletonRangeDirection,
  reason: TimelineSkeletonRangeReason,
): string {
  return `${timelineKey}:skeleton:${direction}:${reason}`;
}

export function skeletonReasonForPaginationReason(
  reason: TimelinePaginationReason | undefined,
): TimelineSkeletonRangeReason {
  switch (reason) {
    case "ScrollbarPrefetch":
    case "ScrollbarRelease":
      return "scrollbar-drag";
    case "Jump":
      return "jump";
    case "ViewportFill":
      return "initial";
    case "Wheel":
    default:
      return "fast-wheel";
  }
}

export function skeletonCursorItemId(
  window: TimelineWindowState,
  direction: TimelineSkeletonRangeDirection,
): string | null {
  if (direction === "after") {
    const item = window.activeItems.at(-1);
    return item ? timelineItemId(item) : null;
  }
  const item = window.activeItems[0];
  return item ? timelineItemId(item) : null;
}

export function findTimelineSkeletonRange(
  window: TimelineWindowState,
  direction: TimelineSkeletonRangeDirection,
): string | null {
  return Array.from(window.skeletonRanges.values()).find((range) => range.direction === direction)?.id ?? null;
}

export function minimumVisibleSkeletonDelay(
  window: TimelineWindowState | undefined,
  rangeId: string | null,
): number | null {
  if (!window || !rangeId) return null;
  const range = window.skeletonRanges.get(rangeId);
  if (!range) return null;
  return minimumVisibleSkeletonRangeDelay(range);
}

export function minimumVisibleSkeletonRangeDelay(range: TimelineSkeletonRange): number {
  const now = Date.now();
  const revealAt = range.createdAt + CHAT_SKELETON.revealDelayMs;
  if (now < revealAt) return 0;
  return Math.max(0, revealAt + CHAT_SKELETON.minVisibleMs - now);
}

export function findMinimumVisiblePrependSkeletonRange(window: TimelineWindowState): TimelineSkeletonRange | null {
  const now = Date.now();
  return Array.from(window.skeletonRanges.values()).find((range) => (
    range.direction === "before"
    && range.status !== "resolved"
    && now >= range.createdAt + CHAT_SKELETON.revealDelayMs
    && now < range.createdAt + CHAT_SKELETON.revealDelayMs + CHAT_SKELETON.minVisibleMs
  )) ?? null;
}

export function createVisibleTimelineSkeletonRange(params: {
  timelineKey: string;
  window: TimelineWindowState;
  direction: Exclude<TimelineSkeletonRangeDirection, "around">;
  reason: TimelineSkeletonRangeReason;
  requestId?: string | null;
  minEstimatedHeightPx?: number;
}): {
  rangeId: string;
  range: TimelineSkeletonRange;
  placement: TimelineSkeletonRangePlacement;
} {
  const rangeId = skeletonRangeId(params.timelineKey, params.direction, params.reason);
  const range = createSkeletonRange({
    id: rangeId,
    direction: params.direction,
    reason: params.reason,
    status: params.requestId ? "loading" : undefined,
    requestId: params.requestId,
    cursorItemId: skeletonCursorItemId(params.window, params.direction),
    rowCount: TIMELINE_INTERACTIVE_PAGE_SIZE,
    minEstimatedHeightPx: params.minEstimatedHeightPx,
    seedOffset: params.direction === "after" ? 10_000 : 0,
    heightProfile: getRecentTimelineSkeletonHeightProfile(),
  });
  return {
    rangeId,
    range,
    placement: params.direction === "after" ? "after" : "before",
  };
}

export function insertPaginationSkeletonRange(params: {
  timelineKey: string;
  timeline: RoomTimeline;
  direction: Exclude<TimelineSkeletonRangeDirection, "around">;
  reason: TimelinePaginationReason | undefined;
  requestId: string;
  minEstimatedHeightPx?: number;
}): { window: TimelineWindowState; rangeId: string | null; autoClear: boolean } {
  const existingRangeId = findTimelineSkeletonRange(params.timeline.window, params.direction);
  if (existingRangeId) {
    const existingRange = params.timeline.window.skeletonRanges.get(existingRangeId);
    return {
      window: params.timeline.window,
      rangeId: existingRangeId,
      autoClear: existingRange?.reason !== "scrollbar-drag",
    };
  }

  const reason = skeletonReasonForPaginationReason(params.reason);
  const { rangeId, range, placement } = createVisibleTimelineSkeletonRange({
    timelineKey: params.timelineKey,
    window: params.timeline.window,
    direction: params.direction,
    reason,
    requestId: params.requestId,
    minEstimatedHeightPx: params.minEstimatedHeightPx,
  });
  return {
    window: insertTimelineSkeletonRange(params.timeline.window, range, placement),
    rangeId,
    autoClear: reason !== "scrollbar-drag",
  };
}

export function buildAroundSkeletonWindow(timelineKey: string, eventId: string): TimelineWindowState {
  return insertTimelineSkeletonRange(
    createTimelineWindowState({ items: [], hitStart: false, hitEnd: false }),
    createSkeletonRange({
      id: skeletonRangeId(timelineKey, "around", "jump"),
      direction: "around",
      reason: "jump",
      cursorItemId: eventId,
      rowCount: TIMELINE_INTERACTIVE_PAGE_SIZE,
      seedOffset: 20_000,
      heightProfile: getRecentTimelineSkeletonHeightProfile(),
    }),
    "before",
  );
}
