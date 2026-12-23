import type { TimelineItemData } from "@/core/types";
import {
  capSideCache,
  itemMatchesScrollToken,
  TIMELINE_WINDOW,
  withDerivedState,
  type TimelineWindowState,
  type TimelineWindowUpdateOptions,
} from "./timeline-window-model";

export function revealTimelineWindowItem(
  state: TimelineWindowState,
  loadedItems: TimelineItemData[],
  scrollToken: string,
  options: TimelineWindowUpdateOptions = {},
): TimelineWindowState | null {
  if (
    state.loadingBefore
    || state.loadingAfter
    || state.queuedBefore
    || state.queuedAfter
    || state.mutationMode !== "normal"
    || state.skeletonRanges.size > 0
  ) {
    return null;
  }

  const targetIndex = loadedItems.findIndex((item) => itemMatchesScrollToken(item, scrollToken));
  if (targetIndex === -1) return null;
  if (state.activeItems.some((item) => itemMatchesScrollToken(item, scrollToken))) return state;

  const maxRows = Math.max(1, options.maxRows ?? TIMELINE_WINDOW.maxRows);
  const activeItemCount = Math.min(maxRows, loadedItems.length);
  const maxStartIndex = loadedItems.length - activeItemCount;
  const startIndex = Math.min(
    Math.max(0, targetIndex - Math.floor(activeItemCount / 2)),
    maxStartIndex,
  );
  const endIndex = startIndex + activeItemCount;
  const sideCacheMaxRows = options.sideCacheMaxRows ?? TIMELINE_WINDOW.sideCacheMaxRows;
  const activeItems = loadedItems.slice(startIndex, endIndex);

  return withDerivedState(state, activeItems, {
    beforeCache: capSideCache(
      loadedItems.slice(0, startIndex),
      sideCacheMaxRows,
      "newest",
    ),
    afterCache: capSideCache(
      loadedItems.slice(endIndex),
      sideCacheMaxRows,
      "oldest",
    ),
  });
}
