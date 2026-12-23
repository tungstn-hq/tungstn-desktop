import type { TimelineEventData, TimelineItemData } from "@/core/types";
import { eventItems, timelineItemId } from "@/features/timeline/model/timeline-normalize";
import {
  buildTimelineWindow,
  detectPureItemAppend,
  timelineBoundaryFlagsFromWindow,
  type RoomTimeline,
} from "./timeline-room-state";
import { detectPureItemPrepend } from "./timeline-state-ops";
import {
  dedupeTimelineItems,
  olderItemsBeforeActiveWindow,
} from "./timeline-window-preservation";
import {
  appendLiveTimelineItems,
  mergeNewerTimelineItems,
  mergeOlderTimelineItems,
  refreshTimelineWindowItems,
  timelineWindowReachesLoadedEnd,
  TIMELINE_WINDOW,
} from "./timeline-window-controller";

const roomEventIndexes = new Map<string, Map<string, TimelineEventData>>();
const roomItemIndexes = new Map<string, Map<string, TimelineItemData>>();

export function setRoomIndex(roomId: string, events: TimelineEventData[]): void {
  roomEventIndexes.set(roomId, new Map(events.map((event) => [event.timeline_item_id, event])));
}

export function setRoomItemIndex(roomId: string, items: TimelineItemData[]): void {
  roomItemIndexes.set(roomId, new Map(items.map((item) => [timelineItemId(item), item])));
}

export function clearRoomIndex(roomId: string): void {
  roomEventIndexes.delete(roomId);
  roomItemIndexes.delete(roomId);
}

export function clearAllRoomIndexes(): void {
  roomEventIndexes.clear();
  roomItemIndexes.clear();
}

export function snapshotRoomEventIndex(
  roomId: string,
  fallbackEvents: TimelineEventData[],
): Map<string, TimelineEventData> {
  return roomEventIndexes.get(roomId)
    ?? new Map(fallbackEvents.map((event) => [event.timeline_item_id, event]));
}

export function snapshotRoomItemIndex(
  roomId: string,
  fallbackItems: TimelineItemData[],
): Map<string, TimelineItemData> {
  return roomItemIndexes.get(roomId)
    ?? new Map(fallbackItems.map((item) => [timelineItemId(item), item]));
}

function indexPrependedItems(
  roomId: string,
  prependedItems: TimelineItemData[],
  allItems: TimelineItemData[],
  prependedEvents: TimelineEventData[],
  allEvents: TimelineEventData[],
): void {
  const itemIndex = roomItemIndexes.get(roomId);
  if (itemIndex) {
    for (const item of prependedItems) itemIndex.set(timelineItemId(item), item);
  } else {
    setRoomItemIndex(roomId, allItems);
  }

  const eventIndex = roomEventIndexes.get(roomId);
  if (eventIndex) {
    for (const event of prependedEvents) eventIndex.set(event.timeline_item_id, event);
  } else {
    setRoomIndex(roomId, allEvents);
  }
}

export function prependTimelineItems(
  roomId: string,
  current: RoomTimeline,
  prependedItems: TimelineItemData[],
  capActiveWindow = false,
) {
  const prependedEvents = eventItems(prependedItems);
  const items = [...prependedItems, ...current.items];
  const events = prependedEvents.length > 0
    ? [...prependedEvents, ...current.events]
    : current.events;
  const window = capActiveWindow
    ? mergeOlderTimelineItems(current.window, prependedItems, { maxRows: TIMELINE_WINDOW.maxRows })
    : mergeOlderTimelineItems(current.window, prependedItems);
  indexPrependedItems(roomId, prependedItems, items, prependedEvents, events);
  return { items, events, window, ...timelineBoundaryFlagsFromWindow(window, items) };
}

export function buildTimelineItemsChange(
  roomId: string,
  current: RoomTimeline,
  nextItems: TimelineItemData[],
) {
  const prependCount = detectPureItemPrepend(current.items, nextItems);
  if (prependCount !== null) {
    const prependedItems = nextItems.slice(0, prependCount);
    const prependedEvents = eventItems(prependedItems);
    const events = prependedEvents.length > 0
      ? [...prependedEvents, ...current.events]
      : current.events;
    const window = mergeOlderTimelineItems(current.window, prependedItems);
    indexPrependedItems(roomId, prependedItems, nextItems, prependedEvents, events);
    return { items: nextItems, events, window, ...timelineBoundaryFlagsFromWindow(window, nextItems) };
  }

  const appendCount = detectPureItemAppend(current.items, nextItems);
  if (appendCount !== null) {
    const appendedItems = nextItems.slice(-appendCount);
    const lastAfter = current.window.afterCache.at(-1);
    const lastLoaded = current.items.at(-1);
    let window = current.window;
    if (lastAfter) {
      // Only append directly into afterCache when it reaches current.items' tail;
      // if afterCache was previously capped and partially served, keep it contiguous
      // and let serveAfterFromLoadedTimelineItems pull the remaining tail from items.
      window = lastLoaded && timelineItemId(lastAfter) === timelineItemId(lastLoaded)
        ? appendLiveTimelineItems(current.window, appendedItems)
        : { ...current.window, sequence: current.window.sequence + 1 };
    } else if (timelineWindowReachesLoadedEnd(current.window, current.items)) {
      window = mergeNewerTimelineItems(current.window, appendedItems);
    } else {
      window = { ...current.window, sequence: current.window.sequence + 1 };
    }
    const events = eventItems(nextItems);
    setRoomItemIndex(roomId, nextItems);
    setRoomIndex(roomId, events);
    return { items: nextItems, events, window, ...timelineBoundaryFlagsFromWindow(window, nextItems) };
  }

  const events = eventItems(nextItems);
  const window = buildTimelineWindow(nextItems, current.hitStart, current.hitEnd);
  setRoomItemIndex(roomId, nextItems);
  setRoomIndex(roomId, events);
  return { items: nextItems, events, window, ...timelineBoundaryFlagsFromWindow(window, nextItems) };
}

export function buildDurableTimelineItemsChange(
  roomId: string,
  current: RoomTimeline,
  nextItems: TimelineItemData[],
  options: { preserveMissingWindowItems?: boolean } = {},
) {
  const events = eventItems(nextItems);
  const extendToLoadedEnd = !options.preserveMissingWindowItems
    && current.window.afterCache.length === 0
    && timelineWindowReachesLoadedEnd(current.window, current.items);
  const window = refreshTimelineWindowItems(
    current.window,
    nextItems,
    {
      preserveMissingItems: options.preserveMissingWindowItems,
      extendToLoadedEnd,
    },
  );
  const indexedItems = dedupeTimelineItems([
    ...window.beforeCache,
    ...window.activeItems,
    ...window.afterCache,
    ...nextItems,
  ]);
  setRoomItemIndex(roomId, indexedItems);
  setRoomIndex(roomId, events);
  return { items: nextItems, events, window, ...timelineBoundaryFlagsFromWindow(window, nextItems) };
}

export function buildFrontPaginationTimelineItemsChange(
  roomId: string,
  current: RoomTimeline,
  nextItems: TimelineItemData[],
) {
  const events = eventItems(nextItems);
  const extendToLoadedEnd = current.window.afterCache.length === 0
    && timelineWindowReachesLoadedEnd(current.window, current.items);
  const refreshedWindow = refreshTimelineWindowItems(current.window, nextItems, {
    extendToLoadedEnd,
  });
  const window = mergeOlderTimelineItems(refreshedWindow, olderItemsBeforeActiveWindow(current, nextItems));
  const indexedItems = dedupeTimelineItems([
    ...window.beforeCache,
    ...window.activeItems,
    ...window.afterCache,
    ...nextItems,
  ]);
  setRoomItemIndex(roomId, indexedItems);
  setRoomIndex(roomId, events);
  return { items: nextItems, events, window, ...timelineBoundaryFlagsFromWindow(window, nextItems) };
}
