import type { TimelineEventData, TimelineItemData } from "@/core/types";
import { eventItems, timelineItemId } from "@/features/timeline/model/timeline-normalize";
import type { TimelineSkeletonRange } from "../components/messages/skeleton-range";

export const TIMELINE_WINDOW = {
  initialRows: 32,
  minRows: 80,
  targetRows: 140,
  maxRows: 220,
  sideCacheMaxRows: 400,
} as const;

export type TimelineWindowRow =
  | { kind: "item"; key: string; item: TimelineItemData }
  | { kind: "skeleton-range"; range: TimelineSkeletonRange };

export interface TimelineWindowState {
  activeRows: TimelineWindowRow[];
  activeItems: TimelineItemData[];
  activeEvents: TimelineEventData[];
  itemsById: Map<string, TimelineItemData>;
  eventsById: Map<string, TimelineEventData>;
  beforeCache: TimelineItemData[];
  afterCache: TimelineItemData[];
  skeletonRanges: Map<string, TimelineSkeletonRange>;
  hitStart: boolean;
  hitEnd: boolean;
  loadingBefore: boolean;
  loadingAfter: boolean;
  queuedBefore: boolean;
  queuedAfter: boolean;
  mutationMode: "normal" | "scrolling" | "scrollbar-held" | "skeleton-resolving";
  sequence: number;
}

export type TimelineWindowReadDirection = "older" | "newer" | "live";

export interface TimelineWindowUpdateOptions {
  anchorToken?: string;
  maxRows?: number;
  sideCacheMaxRows?: number;
  readDirection?: TimelineWindowReadDirection;
}

export interface TimelineWindowCacheServeResult {
  state: TimelineWindowState;
  servedItems: TimelineItemData[];
}

export function itemMatchesScrollToken(item: TimelineItemData, scrollToken: string): boolean {
  const normalizedToken = scrollToken.startsWith("date:")
    ? scrollToken.slice("date:".length)
    : scrollToken;
  if (timelineItemId(item) === normalizedToken) return true;
  if (item.type !== "Event") return false;

  return [
    item.event.remote_event_id,
    item.event.event_or_transaction_id,
    item.event.timeline_item_id,
    item.event.transaction_id,
  ].some((token) => token === normalizedToken);
}

export function timelineWindowReachesLoadedStart(
  state: TimelineWindowState,
  items: TimelineItemData[],
): boolean {
  const firstActive = state.activeItems[0];
  const firstLoaded = items[0];
  if (!firstActive || !firstLoaded) return true;
  return timelineItemId(firstActive) === timelineItemId(firstLoaded);
}

export function timelineWindowReachesLoadedEnd(
  state: TimelineWindowState,
  items: TimelineItemData[],
): boolean {
  const lastActive = state.activeItems.at(-1);
  const lastLoaded = items.at(-1);
  if (!lastActive || !lastLoaded) return true;
  return timelineItemId(lastActive) === timelineItemId(lastLoaded);
}

export function itemRows(items: TimelineItemData[]): TimelineWindowRow[] {
  return items.map((item) => ({ kind: "item", key: timelineItemId(item), item }));
}

export function buildItemMap(items: TimelineItemData[]): Map<string, TimelineItemData> {
  return new Map(items.map((item) => [timelineItemId(item), item]));
}

export function buildEventMap(events: TimelineEventData[]): Map<string, TimelineEventData> {
  return new Map(events.map((event) => [event.timeline_item_id, event]));
}

export function dedupeItems(items: TimelineItemData[]): TimelineItemData[] {
  const seen = new Set<string>();
  const deduped: TimelineItemData[] = [];
  for (const item of items) {
    const id = timelineItemId(item);
    if (seen.has(id)) continue;
    seen.add(id);
    deduped.push(item);
  }
  return deduped;
}

function itemIdSet(items: TimelineItemData[]): Set<string> {
  return new Set(items.map(timelineItemId));
}

function dedupeItemsExcluding(
  items: TimelineItemData[],
  excludedIds: ReadonlySet<string>,
): TimelineItemData[] {
  const seen = new Set(excludedIds);
  const deduped: TimelineItemData[] = [];
  for (const item of items) {
    const id = timelineItemId(item);
    if (seen.has(id)) continue;
    seen.add(id);
    deduped.push(item);
  }
  return deduped;
}

export function capSideCache(items: TimelineItemData[], maxRows: number, keep: "oldest" | "newest"): TimelineItemData[] {
  if (items.length <= maxRows) return items;
  return keep === "oldest" ? items.slice(0, maxRows) : items.slice(-maxRows);
}

export function cleanSideCaches(
  beforeCache: TimelineItemData[],
  afterCache: TimelineItemData[],
  activeItems: TimelineItemData[],
): Pick<TimelineWindowState, "beforeCache" | "afterCache"> {
  const blockedIds = itemIdSet(activeItems);
  const cleanBeforeCache = dedupeItemsExcluding(beforeCache, blockedIds);
  for (const item of cleanBeforeCache) blockedIds.add(timelineItemId(item));
  const cleanAfterCache = dedupeItemsExcluding(afterCache, blockedIds);
  return {
    beforeCache: cleanBeforeCache,
    afterCache: cleanAfterCache,
  };
}

export function withDerivedState(
  state: TimelineWindowState,
  activeItems: TimelineItemData[],
  options: {
    beforeCache?: TimelineItemData[];
    afterCache?: TimelineItemData[];
    sequence?: number;
  } = {},
): TimelineWindowState {
  const activeEvents = eventItems(activeItems);
  const caches = cleanSideCaches(
    options.beforeCache ?? state.beforeCache,
    options.afterCache ?? state.afterCache,
    activeItems,
  );
  return {
    ...state,
    ...caches,
    activeRows: itemRows(activeItems),
    activeItems,
    activeEvents,
    itemsById: buildItemMap(activeItems),
    eventsById: buildEventMap(activeEvents),
    sequence: options.sequence ?? state.sequence + 1,
  };
}

export function createTimelineWindowState(params: {
  items?: TimelineItemData[];
  hitStart?: boolean;
  hitEnd?: boolean;
} = {}): TimelineWindowState {
  const activeItems = dedupeItems(params.items ?? []);
  const activeEvents = eventItems(activeItems);
  return {
    activeRows: itemRows(activeItems),
    activeItems,
    activeEvents,
    itemsById: buildItemMap(activeItems),
    eventsById: buildEventMap(activeEvents),
    beforeCache: [],
    afterCache: [],
    skeletonRanges: new Map(),
    hitStart: params.hitStart ?? false,
    hitEnd: params.hitEnd ?? true,
    loadingBefore: false,
    loadingAfter: false,
    queuedBefore: false,
    queuedAfter: false,
    mutationMode: "normal",
    sequence: 0,
  };
}
