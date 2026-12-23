import type { TimelineItemData } from "@/core/types";
import { eventItems, timelineItemId } from "@/features/timeline/model/timeline-normalize";
import type { TimelineSkeletonRange } from "../components/messages/skeleton-range";
import {
  buildEventMap,
  buildItemMap,
  capSideCache,
  cleanSideCaches,
  createTimelineWindowState,
  dedupeItems,
  itemMatchesScrollToken,
  itemRows,
  TIMELINE_WINDOW,
  withDerivedState,
  type TimelineWindowCacheServeResult,
  type TimelineWindowReadDirection,
  type TimelineWindowRow,
  type TimelineWindowState,
  type TimelineWindowUpdateOptions,
} from "./timeline-window-model";

export type TimelineSkeletonRangePlacement = "before" | "after";

export {
  createTimelineWindowState,
  TIMELINE_WINDOW,
  timelineWindowReachesLoadedEnd,
  timelineWindowReachesLoadedStart,
  type TimelineWindowCacheServeResult,
  type TimelineWindowReadDirection,
  type TimelineWindowRow,
  type TimelineWindowState,
  type TimelineWindowUpdateOptions,
} from "./timeline-window-model";

function truncateActiveWindow(
  state: TimelineWindowState,
  options: TimelineWindowUpdateOptions,
): TimelineWindowState {
  const maxRows = options.maxRows ?? TIMELINE_WINDOW.maxRows;
  if (state.activeItems.length <= maxRows) return state;

  const sideCacheMaxRows = options.sideCacheMaxRows ?? TIMELINE_WINDOW.sideCacheMaxRows;
  const overflow = state.activeItems.length - maxRows;
  const readDirection = options.readDirection ?? "live";

  if (options.anchorToken) {
    const anchorIndex = state.activeItems.findIndex((item) => (
      itemMatchesScrollToken(item, options.anchorToken!)
    ));
    if (anchorIndex >= 0) {
      const start = Math.min(
        Math.max(0, anchorIndex - Math.floor(maxRows / 2)),
        state.activeItems.length - maxRows,
      );
      const end = start + maxRows;
      const activeItems = state.activeItems.slice(start, end);
      const older = state.activeItems.slice(0, start);
      const newer = state.activeItems.slice(end);
      return {
        ...withDerivedState(state, activeItems, {
          beforeCache: capSideCache(
            [...state.beforeCache, ...older],
            sideCacheMaxRows,
            "newest",
          ),
          afterCache: capSideCache(
            [...newer, ...state.afterCache],
            sideCacheMaxRows,
            "oldest",
          ),
        }),
        hitStart: older.length > 0 ? false : state.hitStart,
        hitEnd: newer.length > 0 ? false : state.hitEnd,
      };
    }
  }

  if (readDirection === "older") {
    const activeItems = state.activeItems.slice(0, maxRows);
    const newer = state.activeItems.slice(maxRows);
    return {
      ...withDerivedState(state, activeItems, {
        afterCache: capSideCache([...newer, ...state.afterCache], sideCacheMaxRows, "oldest"),
      }),
      hitEnd: false,
    };
  }

  const activeItems = state.activeItems.slice(overflow);
  const older = state.activeItems.slice(0, overflow);
  return {
    ...withDerivedState(state, activeItems, {
      beforeCache: capSideCache([...state.beforeCache, ...older], sideCacheMaxRows, "newest"),
    }),
    hitStart: false,
  };
}

function truncateActiveWindowIfRequested(
  state: TimelineWindowState,
  options: TimelineWindowUpdateOptions,
  readDirection: TimelineWindowReadDirection,
): TimelineWindowState {
  if (options.maxRows === undefined) return state;
  return truncateActiveWindow(state, {
    ...options,
    readDirection: options.readDirection ?? readDirection,
  });
}

export function createCappedTimelineWindowState(
  params: {
    items?: TimelineItemData[];
    hitStart?: boolean;
    hitEnd?: boolean;
  } = {},
  options: TimelineWindowUpdateOptions = {},
): TimelineWindowState {
  const window = createTimelineWindowState(params);
  return truncateActiveWindow(window, {
    ...options,
    readDirection: options.readDirection ?? "live",
  });
}

export function mergeOlderTimelineItems(
  state: TimelineWindowState,
  olderItems: TimelineItemData[],
  options: TimelineWindowUpdateOptions = {},
): TimelineWindowState {
  const baseState = removeTimelineSkeletonRangesByDirection(state, "before");
  const activeItems = dedupeItems([...olderItems, ...baseState.activeItems]);
  return truncateActiveWindowIfRequested(withDerivedState(baseState, activeItems), options, "older");
}

export function mergeNewerTimelineItems(
  state: TimelineWindowState,
  newerItems: TimelineItemData[],
  options: TimelineWindowUpdateOptions = {},
): TimelineWindowState {
  const baseState = removeTimelineSkeletonRangesByDirection(state, "after");
  const activeItems = dedupeItems([...baseState.activeItems, ...newerItems]);
  return truncateActiveWindowIfRequested(withDerivedState(baseState, activeItems), options, "newer");
}

/**
 * Appends live-edge items. When the user is scrolled up (`afterCache` is non-empty),
 * live items stay queued behind `afterCache` instead of jumping ahead onto `activeItems`.
 */
export function appendLiveTimelineItems(
  state: TimelineWindowState,
  newerItems: TimelineItemData[],
  options: TimelineWindowUpdateOptions = {},
): TimelineWindowState {
  if (state.afterCache.length === 0) {
    return mergeNewerTimelineItems(state, newerItems, options);
  }
  const sideCacheMaxRows = options.sideCacheMaxRows ?? TIMELINE_WINDOW.sideCacheMaxRows;
  const caches = cleanSideCaches(
    state.beforeCache,
    [...state.afterCache, ...newerItems],
    state.activeItems,
  );
  return {
    ...state,
    ...caches,
    afterCache: capSideCache(caches.afterCache, sideCacheMaxRows, "oldest"),
    sequence: state.sequence + 1,
  };
}

export function refreshTimelineWindowItems(
  state: TimelineWindowState,
  items: TimelineItemData[],
  options: { preserveMissingItems?: boolean; extendToLoadedEnd?: boolean } = {},
): TimelineWindowState {
  const itemMap = buildItemMap(items);
  const refreshItem = (item: TimelineItemData): TimelineItemData | null =>
    itemMap.get(timelineItemId(item)) ?? (options.preserveMissingItems ? item : null);

  let refreshedActiveItems: TimelineItemData[];
  let refreshedActiveRows: TimelineWindowRow[];
  let nextBeforeCache: TimelineItemData[];
  let nextAfterCache: TimelineItemData[];

  if (options.preserveMissingItems) {
    refreshedActiveItems = state.activeItems
      .map(refreshItem)
      .filter((item): item is TimelineItemData => Boolean(item));
    refreshedActiveRows = state.activeRows.flatMap((row): TimelineWindowRow[] => {
      if (row.kind === "skeleton-range") return [row];
      const item = itemMap.get(row.key) ?? row.item;
      return [{ kind: "item", key: row.key, item }];
    });
    nextBeforeCache = state.beforeCache
      .map(refreshItem)
      .filter((item): item is TimelineItemData => Boolean(item));
    nextAfterCache = state.afterCache
      .map(refreshItem)
      .filter((item): item is TimelineItemData => Boolean(item));
  } else {
    const activeIdSet = new Set(state.activeItems.map(timelineItemId));
    let firstActiveIndex = -1;
    let lastActiveIndex = -1;
    for (let i = 0; i < items.length; i++) {
      if (activeIdSet.has(timelineItemId(items[i]!))) {
        if (firstActiveIndex === -1) firstActiveIndex = i;
        lastActiveIndex = i;
      }
    }

    if (firstActiveIndex >= 0 && lastActiveIndex >= firstActiveIndex) {
      const activeEndExclusive = options.extendToLoadedEnd
        ? items.length
        : lastActiveIndex + 1;
      refreshedActiveItems = dedupeItems(items.slice(firstActiveIndex, activeEndExclusive));
      const beforeSkeletonRows = state.activeRows.filter(
        (row): row is Extract<TimelineWindowRow, { kind: "skeleton-range" }> =>
          row.kind === "skeleton-range" && row.range.direction !== "after",
      );
      const afterSkeletonRows = state.activeRows.filter(
        (row): row is Extract<TimelineWindowRow, { kind: "skeleton-range" }> =>
          row.kind === "skeleton-range" && row.range.direction === "after",
      );
      refreshedActiveRows = [
        ...beforeSkeletonRows,
        ...itemRows(refreshedActiveItems),
        ...afterSkeletonRows,
      ];
      nextBeforeCache = state.beforeCache.length > 0
        ? capSideCache(
          items.slice(0, firstActiveIndex),
          TIMELINE_WINDOW.sideCacheMaxRows,
          "newest",
        )
        : [];
      nextAfterCache = state.afterCache.length > 0
        ? capSideCache(
          items.slice(activeEndExclusive),
          TIMELINE_WINDOW.sideCacheMaxRows,
          "oldest",
        )
        : [];
    } else {
      refreshedActiveItems = state.activeItems
        .map(refreshItem)
        .filter((item): item is TimelineItemData => Boolean(item));
      refreshedActiveRows = state.activeRows.flatMap((row): TimelineWindowRow[] => {
        if (row.kind === "skeleton-range") return [row];
        const item = itemMap.get(row.key) ?? null;
        return item ? [{ kind: "item", key: row.key, item }] : [];
      });
      nextBeforeCache = state.beforeCache
        .map(refreshItem)
        .filter((item): item is TimelineItemData => Boolean(item));
      nextAfterCache = state.afterCache
        .map(refreshItem)
        .filter((item): item is TimelineItemData => Boolean(item));
    }
  }

  const refreshedActiveEvents = eventItems(refreshedActiveItems);
  const refreshedCaches = cleanSideCaches(
    nextBeforeCache,
    nextAfterCache,
    refreshedActiveItems,
  );

  return {
    ...state,
    ...refreshedCaches,
    activeRows: refreshedActiveRows,
    activeItems: refreshedActiveItems,
    activeEvents: refreshedActiveEvents,
    itemsById: buildItemMap(refreshedActiveItems),
    eventsById: buildEventMap(refreshedActiveEvents),
    sequence: state.sequence + 1,
  };
}

export function removeTimelineWindowItems(
  state: TimelineWindowState,
  shouldRemove: (item: TimelineItemData) => boolean,
): TimelineWindowState {
  const filterItems = (items: TimelineItemData[]): TimelineItemData[] => (
    items.filter((item) => !shouldRemove(item))
  );
  const activeItems = filterItems(state.activeItems);
  const beforeCache = filterItems(state.beforeCache);
  const afterCache = filterItems(state.afterCache);

  if (
    activeItems.length === state.activeItems.length
    && beforeCache.length === state.beforeCache.length
    && afterCache.length === state.afterCache.length
  ) {
    return state;
  }

  const activeRows = state.activeRows.flatMap((row): TimelineWindowRow[] => {
    if (row.kind === "skeleton-range") return [row];
    return shouldRemove(row.item) ? [] : [row];
  });
  const activeEvents = eventItems(activeItems);
  const refreshedCaches = cleanSideCaches(beforeCache, afterCache, activeItems);

  return {
    ...state,
    ...refreshedCaches,
    activeRows,
    activeItems,
    activeEvents,
    itemsById: buildItemMap(activeItems),
    eventsById: buildEventMap(activeEvents),
    sequence: state.sequence + 1,
  };
}

export function replaceTimelineWindowItems(
  state: TimelineWindowState,
  items: TimelineItemData[],
): TimelineWindowState {
  const replaced = createTimelineWindowState({
    items,
    hitStart: state.hitStart,
    hitEnd: state.hitEnd,
  });

  return {
    ...replaced,
    loadingBefore: state.loadingBefore,
    loadingAfter: state.loadingAfter,
    queuedBefore: state.queuedBefore,
    queuedAfter: state.queuedAfter,
    mutationMode: state.mutationMode,
    sequence: state.sequence + 1,
  };
}

export function serveBeforeFromTimelineCache(
  state: TimelineWindowState,
  cursorItemId: string | null,
  limit = 20,
  options: TimelineWindowUpdateOptions = {},
): TimelineWindowCacheServeResult | null {
  const firstActiveId = state.activeItems[0] ? timelineItemId(state.activeItems[0]) : null;
  if (!cursorItemId || cursorItemId !== firstActiveId || state.beforeCache.length === 0) return null;

  const servedItems = state.beforeCache.slice(-limit);
  const beforeCache = state.beforeCache.slice(0, -servedItems.length);
  const nextState = mergeOlderTimelineItems(
    { ...state, beforeCache },
    servedItems,
    options,
  );
  return { state: nextState, servedItems };
}

export function serveAfterFromTimelineCache(
  state: TimelineWindowState,
  cursorItemId: string | null,
  limit = 20,
  options: TimelineWindowUpdateOptions = {},
): TimelineWindowCacheServeResult | null {
  const lastActiveId = state.activeItems.at(-1) ? timelineItemId(state.activeItems.at(-1)!) : null;
  if (!cursorItemId || cursorItemId !== lastActiveId || state.afterCache.length === 0) return null;

  const servedItems = state.afterCache.slice(0, limit);
  const afterCache = state.afterCache.slice(servedItems.length);
  const nextState = mergeNewerTimelineItems(
    { ...state, afterCache },
    servedItems,
    options,
  );
  return { state: nextState, servedItems };
}

export function unpaginateTimelineWindow(
  state: TimelineWindowState,
  backwards: boolean,
  scrollToken: string,
  options: TimelineWindowUpdateOptions = {},
): TimelineWindowState {
  const markerIndex = state.activeItems.findIndex((item) => itemMatchesScrollToken(item, scrollToken));
  if (markerIndex === -1) return state;

  const sideCacheMaxRows = options.sideCacheMaxRows ?? TIMELINE_WINDOW.sideCacheMaxRows;

  if (backwards) {
    const removedItems = state.activeItems.slice(0, markerIndex + 1);
    const activeItems = state.activeItems.slice(markerIndex + 1);
    if (removedItems.length === 0 || activeItems.length < TIMELINE_WINDOW.minRows) return state;

    return {
      ...withDerivedState(state, activeItems, {
        beforeCache: capSideCache([...state.beforeCache, ...removedItems], sideCacheMaxRows, "newest"),
      }),
    };
  }

  const removedItems = state.activeItems.slice(markerIndex);
  const activeItems = state.activeItems.slice(0, markerIndex);
  if (removedItems.length === 0 || activeItems.length < TIMELINE_WINDOW.minRows) return state;

  return {
    ...withDerivedState(state, activeItems, {
      afterCache: capSideCache([...removedItems, ...state.afterCache], sideCacheMaxRows, "oldest"),
    }),
  };
}

export function insertTimelineSkeletonRange(
  state: TimelineWindowState,
  range: TimelineSkeletonRange,
  placement: TimelineSkeletonRangePlacement,
): TimelineWindowState {
  const skeletonRanges = new Map(state.skeletonRanges);
  skeletonRanges.set(range.id, range);
  const rangeRow: TimelineWindowRow = { kind: "skeleton-range", range };
  const activeRows = state.activeRows.filter((row) => (
    row.kind !== "skeleton-range" || row.range.id !== range.id
  ));
  return {
    ...state,
    activeRows: placement === "before" ? [rangeRow, ...activeRows] : [...activeRows, rangeRow],
    skeletonRanges,
    sequence: state.sequence + 1,
  };
}

export function stageTimelineSkeletonRangeResolution(
  state: TimelineWindowState,
  rangeId: string,
  resolvedItems: TimelineItemData[],
): TimelineWindowState {
  const existing = state.skeletonRanges.get(rangeId);
  if (!existing) return state;

  const range: TimelineSkeletonRange = {
    ...existing,
    status: "resolved",
    resolvedItems,
  };
  const skeletonRanges = new Map(state.skeletonRanges);
  skeletonRanges.set(rangeId, range);
  return {
    ...state,
    activeRows: state.activeRows.map((row) => (
      row.kind === "skeleton-range" && row.range.id === rangeId
        ? { kind: "skeleton-range", range }
        : row
    )),
    skeletonRanges,
    sequence: state.sequence + 1,
  };
}

export function removeTimelineSkeletonRange(
  state: TimelineWindowState,
  rangeId: string,
): TimelineWindowState {
  if (!state.skeletonRanges.has(rangeId)) return state;
  const skeletonRanges = new Map(state.skeletonRanges);
  skeletonRanges.delete(rangeId);
  return {
    ...state,
    activeRows: state.activeRows.filter((row) => row.kind !== "skeleton-range" || row.range.id !== rangeId),
    skeletonRanges,
    sequence: state.sequence + 1,
  };
}

export function removeTimelineSkeletonRangesByDirection(
  state: TimelineWindowState,
  direction: TimelineSkeletonRange["direction"],
): TimelineWindowState {
  const matchingIds = new Set(
    Array.from(state.skeletonRanges.values())
      .filter((range) => range.direction === direction)
      .map((range) => range.id),
  );
  if (matchingIds.size === 0) return state;

  const skeletonRanges = new Map(state.skeletonRanges);
  for (const id of matchingIds) skeletonRanges.delete(id);

  return {
    ...state,
    activeRows: state.activeRows.filter((row) => (
      row.kind !== "skeleton-range" || !matchingIds.has(row.range.id)
    )),
    skeletonRanges,
    mutationMode: skeletonRanges.size === 0 ? "normal" : state.mutationMode,
    sequence: state.sequence + 1,
  };
}
