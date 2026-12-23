/**
 * Skeleton placeholder rows used during initial room load.
 */

import { Skeleton } from "@/components/ui/skeleton";
import type { TimelineEventData, TimelineItemData } from "@/core/types";
import { CHAT_SKELETON } from "./message-list.constants";
import {
    createSkeletonRange,
    getSkeletonRowEstimate,
    skeletonWidth,
    type TimelineSkeletonRange,
    type TimelineSkeletonRangeDirection,
    type TimelineSkeletonRangeReason,
    type TimelineSkeletonRangeStatus,
    type TimelineSkeletonRowEstimate,
} from "./skeleton-range";

export const SKELETON_COUNT = 42;

export { createSkeletonRange, getSkeletonRowEstimate };
export type {
    TimelineSkeletonRange,
    TimelineSkeletonRangeDirection,
    TimelineSkeletonRangeReason,
    TimelineSkeletonRangeStatus,
    TimelineSkeletonRowEstimate,
};

export type ListItem =
    | { kind: "event"; event: TimelineEventData }
    | { kind: "virtual"; item: Exclude<TimelineItemData, { type: "Event" }> }
    | {
        kind: "skeleton";
        seed: number;
        estimatedHeight?: number;
        rangeId?: string;
        rangeIndex?: number;
        rangeDirection?: TimelineSkeletonRangeDirection;
        rangeRowCount?: number;
        showSender?: boolean;
        mediaLike?: boolean;
    }
    | { kind: "skeleton-range"; range: TimelineSkeletonRange };

export function seededRandom(seed: number): number {
    const x = Math.sin(seed * 9301 + 49297) * 49267;
    return x - Math.floor(x);
}

const INITIAL_SKELETON_PROFILE = {
    compactRowPx: CHAT_SKELETON.compactRowPx,
    normalRowPx: 40,
    tallRowPx: CHAT_SKELETON.tallRowPx,
    compactWeight: 0.35,
    normalWeight: 0.65,
    tallWeight: 0,
};

export function SkeletonItem({
    seed,
    showSender,
    mediaLike,
    estimatedHeight,
}: {
    seed: number;
    showSender?: boolean;
    mediaLike?: boolean;
    estimatedHeight?: number | null;
}) {
    const estimated = getSkeletonRowEstimate(seed);
    const rowHeight = estimatedHeight ?? estimated.estimatedHeight;
    const resolvedShowSender = showSender ?? estimated.showSender;
    const resolvedMediaLike = mediaLike ?? estimated.mediaLike;
    const isTall = resolvedMediaLike || rowHeight >= CHAT_SKELETON.tallRowPx * 0.7;
    const isCompact = !resolvedShowSender && !isTall;
    const showSecondLine = isTall || rowHeight >= CHAT_SKELETON.normalRowPx + 20;

    if (isCompact) {
        return (
            <div className="flex h-full min-h-0 items-center gap-3 overflow-hidden px-4">
                <div className="w-9 shrink-0" />
                <div className="min-w-0 flex-1">
                    <Skeleton className={`h-3 rounded ${skeletonWidth(seed, 0)}`} />
                </div>
            </div>
        );
    }

    if (!isTall) {
        return (
            <div className="flex h-full min-h-0 items-start gap-3 overflow-hidden px-4 py-1.5">
                <div className="w-9 shrink-0 pt-0.5">
                    {resolvedShowSender && <Skeleton className="h-7 w-7 rounded-full" />}
                </div>
                <div className="min-w-0 flex-1 space-y-1 pt-0.5">
                    {resolvedShowSender && (
                        <div className="flex items-center gap-2">
                            <Skeleton className={`h-2.5 rounded ${seededRandom(seed * 3) < 0.5 ? "w-20" : "w-28"}`} />
                            <Skeleton className="h-2 w-10 rounded" />
                        </div>
                    )}
                    <Skeleton className={`h-3 rounded ${skeletonWidth(seed, 0)}`} />
                    {showSecondLine && (
                        <Skeleton className={`h-3 rounded ${skeletonWidth(seed, 1)}`} />
                    )}
                </div>
            </div>
        );
    }

    const mediaHeight = Math.max(72, Math.min(150, rowHeight - 86));
    return (
        <div className="flex h-full min-h-0 gap-3 overflow-hidden px-4 pb-2 pt-3">
            <div className="w-9 shrink-0">
                {resolvedShowSender && <Skeleton className="h-9 w-9 rounded-full" />}
            </div>
            <div className="min-w-0 flex-1 space-y-1.5 pb-0.5">
                {resolvedShowSender && (
                    <div className="flex items-center gap-2">
                        <Skeleton className={`h-3.5 rounded ${seededRandom(seed * 3) < 0.5 ? "w-20" : "w-28"}`} />
                        <Skeleton className="h-2.5 w-10 rounded" />
                    </div>
                )}
                <Skeleton className={`h-4 rounded ${skeletonWidth(seed, 0)}`} />
                {showSecondLine && (
                    <Skeleton className={`h-4 rounded ${skeletonWidth(seed, 1)}`} />
                )}
                <Skeleton
                    className="mt-2 w-full max-w-sm rounded-md"
                    style={{ height: `${mediaHeight}px` }}
                />
            </div>
        </div>
    );
}

export const SKELETON_ITEMS: ListItem[] = Array.from({ length: SKELETON_COUNT }, (_, i) => {
    const { estimatedHeight, showSender, mediaLike } = getSkeletonRowEstimate(
        i,
        `initial-skeleton-${i}`,
        INITIAL_SKELETON_PROFILE,
    );
    return {
        kind: "skeleton" as const,
        seed: i,
        estimatedHeight,
        showSender,
        mediaLike,
    };
});
