import type { TimelineEventData, TimelineItemData } from "@/core/types";
import { eventItems, timelineItemId } from "@/features/timeline/model/timeline-normalize";
import {
  createCappedTimelineWindowState,
  mergeNewerTimelineItems,
  mergeOlderTimelineItems,
  timelineWindowReachesLoadedEnd,
  timelineWindowReachesLoadedStart,
  TIMELINE_WINDOW,
  type TimelineWindowCacheServeResult,
  type TimelineWindowState,
} from "./timeline-window-controller";

export type TimelineMode =
  | { kind: "live" }
  | { kind: "event"; eventId: string };

export type TimelineLifecycle = "cold-opening" | "warm-refreshing" | "ready";

export interface RoomTimeline {
  sourceItems?: TimelineItemData[];
  generation?: number;
  fullyReadEventId?: string | null;
  isMarkedUnread?: boolean;
  presentationKey?: string;
  domMutationPaused?: boolean;
  openError?: boolean;
  items: TimelineItemData[];
  events: TimelineEventData[];
  window: TimelineWindowState;
  hitStart: boolean;
  hitEnd: boolean;
  lifecycle: TimelineLifecycle;
  mode: TimelineMode;
}

export function timelineLifecycleIsRefreshing(lifecycle: TimelineLifecycle): boolean {
  return lifecycle !== "ready";
}

export function timelinePresentationIsPending(lifecycle: TimelineLifecycle): boolean {
  return lifecycle === "cold-opening";
}

export function canReuseLiveTimelinePresentation(
  timeline: RoomTimeline | undefined,
  forceRefresh: boolean,
): timeline is RoomTimeline {
  return !forceRefresh
    && timeline?.lifecycle === "ready"
    && timeline.mode.kind === "live"
    && (timeline.items.length > 0 || timeline.hitStart);
}

export function touchRoomOrder(order: string[], key: string): string[] {
  const next = order.filter((id) => id !== key);
  next.push(key);
  return next;
}

export function liveTimelineMode(): TimelineMode {
  return { kind: "live" };
}

export function eventTimelineMode(eventId: string): TimelineMode {
  return { kind: "event", eventId };
}

export function detectPureItemAppend(current: TimelineItemData[], next: TimelineItemData[]): number | null {
  if (next.length <= current.length) return null;
  for (let i = 0; i < current.length; i++) {
    if (timelineItemId(next[i]!) !== timelineItemId(current[i]!)) return null;
  }
  return next.length - current.length;
}

export function buildTimelineWindow(
  items: TimelineItemData[],
  hitStart: boolean,
  hitEnd: boolean,
): TimelineWindowState {
  return createCappedTimelineWindowState({ items, hitStart, hitEnd });
}

export function buildInitialTimelineWindow(
  items: TimelineItemData[],
  hitStart: boolean,
  hitEnd: boolean,
  anchorToken?: string,
): TimelineWindowState {
  return createCappedTimelineWindowState(
    { items, hitStart, hitEnd },
    {
      anchorToken,
      maxRows: TIMELINE_WINDOW.initialRows,
    },
  );
}

export function syncTimelineWindowMeta(
  window: TimelineWindowState,
  updates: Partial<Pick<TimelineWindowState, "hitStart" | "hitEnd" | "loadingBefore" | "loadingAfter">>,
): TimelineWindowState {
  return { ...window, ...updates, sequence: window.sequence + 1 };
}

export function timelineBoundaryFlagsFromWindow(
  window: TimelineWindowState,
  loadedItems: TimelineItemData[],
): Pick<RoomTimeline, "hitStart" | "hitEnd"> {
  const hasLoadedItemsBeforeWindow = !timelineWindowReachesLoadedStart(window, loadedItems);
  const hasLoadedItemsAfterWindow = !timelineWindowReachesLoadedEnd(window, loadedItems);
  return {
    hitStart: window.beforeCache.length > 0 || hasLoadedItemsBeforeWindow ? false : window.hitStart,
    hitEnd: window.afterCache.length > 0 || hasLoadedItemsAfterWindow ? false : window.hitEnd,
  };
}

function timelineItemIndex(items: TimelineItemData[], item: TimelineItemData | undefined): number {
  if (!item) return -1;
  const id = timelineItemId(item);
  return items.findIndex((candidate) => timelineItemId(candidate) === id);
}

export function serveBeforeFromLoadedTimelineItems(
  timeline: RoomTimeline,
  limit: number,
): TimelineWindowCacheServeResult | null {
  const firstActiveIndex = timelineItemIndex(timeline.items, timeline.window.activeItems[0]);
  if (firstActiveIndex <= 0) return null;

  const startIndex = Math.max(0, firstActiveIndex - limit);
  const servedItems = timeline.items.slice(startIndex, firstActiveIndex);
  const state = mergeOlderTimelineItems(timeline.window, servedItems);
  return {
    state: {
      ...state,
      hitStart: startIndex === 0 ? (timeline.window.hitStart || timeline.hitStart) : timeline.window.hitStart,
    },
    servedItems,
  };
}

export function serveAfterFromLoadedTimelineItems(
  timeline: RoomTimeline,
  limit: number,
): TimelineWindowCacheServeResult | null {
  const lastActiveIndex = timelineItemIndex(timeline.items, timeline.window.activeItems.at(-1));
  if (lastActiveIndex < 0 || lastActiveIndex >= timeline.items.length - 1) return null;

  const endIndex = Math.min(timeline.items.length, lastActiveIndex + 1 + limit);
  const servedItems = timeline.items.slice(lastActiveIndex + 1, endIndex);
  const state = mergeNewerTimelineItems(timeline.window, servedItems);
  return {
    state: {
      ...state,
      hitEnd: endIndex === timeline.items.length ? (timeline.window.hitEnd || timeline.hitEnd) : timeline.window.hitEnd,
    },
    servedItems,
  };
}

export function timelineContainsEventId(timeline: RoomTimeline | undefined, eventId: string): boolean {
  if (!timeline) return false;
  return timeline.events.some((event) => (
    event.remote_event_id === eventId
    || event.event_or_transaction_id === eventId
    || event.timeline_item_id === eventId
  ));
}

export function roomTimelineFromItems(params: {
  items: TimelineItemData[];
  hitStart: boolean;
  hitEnd: boolean;
  lifecycle?: TimelineLifecycle;
  mode: TimelineMode;
}): RoomTimeline {
  const events = eventItems(params.items);
  return {
    sourceItems: params.items,
    items: params.items,
    events,
    window: buildTimelineWindow(params.items, params.hitStart, params.hitEnd),
    hitStart: params.hitStart,
    hitEnd: params.hitEnd,
    lifecycle: params.lifecycle ?? "ready",
    mode: params.mode,
  };
}
