/**
 * Skeleton placeholder items used during initial room load.
 */

import type { TimelineEventData, TimelineItemData } from "@/core/types";
import { CHAT_SKELETON } from "./message-list.constants";
import {
    createSkeletonRange,
    getSkeletonRowEstimate,
    type TimelineSkeletonRange,
    type TimelineSkeletonRangeDirection,
} from "./skeleton-range";

const SKELETON_COUNT = 42;

export { createSkeletonRange };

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

const INITIAL_SKELETON_PROFILE = {
    compactRowPx: CHAT_SKELETON.compactRowPx,
    normalRowPx: 40,
    tallRowPx: CHAT_SKELETON.tallRowPx,
    compactWeight: 0.35,
    normalWeight: 0.65,
    tallWeight: 0,
};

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
