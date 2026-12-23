import type { TimelineEventData } from "@/core/types";
import { CHAT_SKELETON } from "../message-list.constants";
import type { TimelineSkeletonHeightProfile } from "../skeleton-range";
import { measuredCacheKey } from "./signatures";
import type { TimelineRowHeightVariant } from "./model";

const MEASURED_HEIGHT_CACHE_MAX = 20_000;
const RECENT_MEASURED_HEIGHTS_MAX = 100;

const measuredHeightCache = new Map<string, number>();
const recentMeasuredHeights: number[] = [];

export function getMeasuredTimelineRowHeight(
  event: TimelineEventData,
  widthBucket: number,
  variant: TimelineRowHeightVariant = "default",
): number | null {
  return measuredHeightCache.get(measuredCacheKey(event, widthBucket, variant)) ?? null;
}

export function setMeasuredTimelineRowHeight(
  event: TimelineEventData,
  widthBucket: number,
  height: number,
  variant: TimelineRowHeightVariant = "default",
): void {
  const rounded = Math.max(1, Math.ceil(height));
  measuredHeightCache.set(measuredCacheKey(event, widthBucket, variant), rounded);
  recentMeasuredHeights.push(rounded);
  if (recentMeasuredHeights.length > RECENT_MEASURED_HEIGHTS_MAX) {
    recentMeasuredHeights.splice(0, recentMeasuredHeights.length - RECENT_MEASURED_HEIGHTS_MAX);
  }
  if (measuredHeightCache.size > MEASURED_HEIGHT_CACHE_MAX) {
    const oldestKey = measuredHeightCache.keys().next().value;
    if (oldestKey) measuredHeightCache.delete(oldestKey);
  }
}

function percentile(sorted: number[], ratio: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.max(0, Math.min(sorted.length - 1, Math.round((sorted.length - 1) * ratio)));
  return sorted[index] ?? sorted[0] ?? 0;
}

export function getRecentTimelineSkeletonHeightProfile(): TimelineSkeletonHeightProfile {
  if (recentMeasuredHeights.length < 8) {
    return {
      compactRowPx: CHAT_SKELETON.compactRowPx,
      normalRowPx: CHAT_SKELETON.normalRowPx,
      tallRowPx: CHAT_SKELETON.tallRowPx,
      compactWeight: 0.45,
      normalWeight: 0.45,
      tallWeight: 0.10,
    };
  }

  const sorted = [...recentMeasuredHeights].sort((a, b) => a - b);
  const compactRowPx = Math.max(1, percentile(sorted, 0.20));
  const normalRowPx = Math.max(compactRowPx, percentile(sorted, 0.55));
  const tallRowPx = Math.max(normalRowPx, percentile(sorted, 0.92));
  let compactCount = 0;
  let normalCount = 0;
  let tallCount = 0;
  for (const height of recentMeasuredHeights) {
    const compactDistance = Math.abs(height - compactRowPx);
    const normalDistance = Math.abs(height - normalRowPx);
    const tallDistance = Math.abs(height - tallRowPx);
    if (tallDistance <= compactDistance && tallDistance <= normalDistance) {
      tallCount += 1;
    } else if (normalDistance <= compactDistance) {
      normalCount += 1;
    } else {
      compactCount += 1;
    }
  }
  const total = Math.max(1, compactCount + normalCount + tallCount);

  return {
    compactRowPx,
    normalRowPx,
    tallRowPx,
    compactWeight: compactCount / total,
    normalWeight: normalCount / total,
    tallWeight: tallCount / total,
  };
}
