import type { TimelineDiff, TimelineItemData } from "@/core/types";
import { timelineItemId } from "@/features/timeline/model/timeline-normalize";

export type DurableWindowPreservation = "none" | "refresh" | "preserve-missing" | "front-prepend";

export interface TimelineWindowPreservationSource {
  items: TimelineItemData[];
  window: {
    activeItems: TimelineItemData[];
    beforeCache: TimelineItemData[];
    afterCache: TimelineItemData[];
    loadingBefore: boolean;
  };
}

export function diffStructuralCounts(diffs: TimelineDiff[], previousLength: number): {
  inserted: number;
  removed: number;
  authoritativeReplace: boolean;
} {
  let inserted = 0;
  let removed = 0;
  let length = previousLength;
  let authoritativeReplace = false;

  for (const diff of diffs) {
    switch (diff.op) {
      case "Append":
        inserted += diff.values.length;
        length += diff.values.length;
        break;
      case "Clear":
        removed += length;
        length = 0;
        authoritativeReplace = true;
        break;
      case "Insert":
        inserted += 1;
        length += 1;
        break;
      case "PushBack":
      case "PushFront":
        inserted += 1;
        length += 1;
        break;
      case "PopBack":
      case "PopFront":
        removed += length > 0 ? 1 : 0;
        length = Math.max(0, length - 1);
        break;
      case "Remove":
        removed += diff.index < length ? 1 : 0;
        length = diff.index < length ? length - 1 : length;
        break;
      case "Reset":
        inserted += diff.values.length;
        removed += length;
        length = diff.values.length;
        authoritativeReplace = true;
        break;
      case "Truncate": {
        const nextLength = Math.max(0, Math.min(length, diff.length));
        removed += length - nextLength;
        length = nextLength;
        break;
      }
      case "Set":
        break;
    }
  }

  return { inserted, removed, authoritativeReplace };
}

export function dedupeTimelineItems(items: TimelineItemData[]): TimelineItemData[] {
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

export function isFrontPaginationRewrite(
  diffs: TimelineDiff[],
  minimumFrontInsertedItems: number,
): boolean {
  let insertedAtFront = 0;
  let removedAtFront = 0;

  for (const diff of diffs) {
    switch (diff.op) {
      case "Insert":
        if (diff.index > insertedAtFront) return false;
        insertedAtFront += 1;
        break;
      case "PushFront":
        insertedAtFront += 1;
        break;
      case "Remove":
        if (diff.index !== 0) return false;
        removedAtFront += 1;
        break;
      case "PopFront":
        removedAtFront += 1;
        break;
      case "Set":
        break;
      default:
        return false;
    }
  }

  const maxExpectedDividerChurn = Math.max(5, Math.floor(insertedAtFront / 8));
  return insertedAtFront >= minimumFrontInsertedItems
    && removedAtFront > 0
    && removedAtFront <= maxExpectedDividerChurn;
}

export function olderItemsBeforeActiveWindow(
  current: TimelineWindowPreservationSource,
  nextItems: TimelineItemData[],
): TimelineItemData[] {
  const activeItems = current.window.activeItems;
  const activeIds = new Set(activeItems.map(timelineItemId));
  if (activeIds.size === 0) return [];

  const activeEventIds = new Set(
    activeItems
      .filter((item) => item.type === "Event")
      .map(timelineItemId),
  );
  const firstRetainedActiveEventIndex = nextItems.findIndex((item) => (
    item.type === "Event" && activeEventIds.has(timelineItemId(item))
  ));
  const firstRetainedActiveIndex = firstRetainedActiveEventIndex >= 0
    ? firstRetainedActiveEventIndex
    : nextItems.findIndex((item) => activeIds.has(timelineItemId(item)));
  if (firstRetainedActiveIndex <= 0) return [];

  const beforeAnchor = nextItems.slice(0, firstRetainedActiveIndex);
  const retainedPrefixCount = beforeAnchor.findIndex((item, index) => (
    !activeItems[index] || timelineItemId(item) !== timelineItemId(activeItems[index]!)
  ));
  const onlyRetainedActivePrefix = retainedPrefixCount === -1;
  return onlyRetainedActivePrefix ? [] : beforeAnchor;
}

export function activeWindowStartsAtTimelineFront(current: TimelineWindowPreservationSource): boolean {
  const firstActive = current.window.activeItems[0];
  const firstItem = current.items[0];
  return Boolean(firstActive && firstItem && timelineItemId(firstActive) === timelineItemId(firstItem));
}

function isPureAppendDiffBatch(diffs: TimelineDiff[]): boolean {
  return diffs.length > 0 && diffs.every((diff) => diff.op === "PushBack" || diff.op === "Append");
}

function hasSparseActiveOverlap(
  current: TimelineWindowPreservationSource,
  nextItems: TimelineItemData[],
): boolean {
  const activeIds = current.window.activeItems.map(timelineItemId);
  if (activeIds.length === 0) return false;

  const nextIds = new Set(nextItems.map(timelineItemId));
  const overlap = activeIds.filter((id) => nextIds.has(id)).length;
  return overlap < Math.min(10, Math.ceil(activeIds.length / 4));
}

export function durableWindowPreservation(
  current: TimelineWindowPreservationSource,
  nextItems: TimelineItemData[],
  diffs: TimelineDiff[],
  options: { minimumFrontInsertedItems: number },
): DurableWindowPreservation {
  const structural = diffStructuralCounts(diffs, current.items.length);
  if (structural.authoritativeReplace) return "none";

  const isContentOnlyUpdate = structural.inserted === 0 && structural.removed === 0;
  if (isContentOnlyUpdate) return current.window.activeItems.length > 0 ? "refresh" : "none";

  const previousOlderItems = olderItemsBeforeActiveWindow(current, current.items);
  const olderItems = olderItemsBeforeActiveWindow(current, nextItems);
  const isLoadingBackwards = current.window.loadingBefore;
  const isAtLocalFront = current.window.beforeCache.length === 0
    && previousOlderItems.length === 0
    && (current.window.afterCache.length > 0 || activeWindowStartsAtTimelineFront(current));
  if (olderItems.length > 0 && isAtLocalFront && (isLoadingBackwards || structural.inserted > 0)) {
    return "front-prepend";
  }

  if (isFrontPaginationRewrite(diffs, options.minimumFrontInsertedItems)) {
    if (current.window.activeItems.length === 0) return "none";
    return activeWindowStartsAtTimelineFront(current) || (olderItems.length > 0 && isAtLocalFront)
      ? "front-prepend"
      : "refresh";
  }

  const isLargeStructuralReplacement = structural.inserted >= 20 && structural.removed >= 20;
  if (isLargeStructuralReplacement && hasSparseActiveOverlap(current, nextItems)) {
    return "preserve-missing";
  }

  if (current.window.activeItems.length === 0) return "none";
  if (isPureAppendDiffBatch(diffs)) return "none";

  // Non-authoritative structural edits (decryption replacements, divider churn,
  // removals, or mixed edits) that still overlap with the active window must
  // refresh the existing window instead of falling through to a live-edge
  // window rebuild that dumps afterCache or evicts scrolled-up history.
  if (!hasSparseActiveOverlap(current, nextItems)) {
    return "refresh";
  }

  return "none";
}
