import type { TimelineItemData } from "@/core/types";
import { CHAT_SKELETON } from "./message-list.constants";

export type TimelineSkeletonRangeDirection = "before" | "after" | "around";
export type TimelineSkeletonRangeReason = "scrollbar-drag" | "fast-wheel" | "jump" | "initial";
export type TimelineSkeletonRangeStatus = "estimated" | "loading" | "resolved" | "failed";

export interface TimelineSkeletonRowEstimate {
    key: string;
    seed: number;
    estimatedHeight: number;
    showSender: boolean;
    mediaLike: boolean;
}

export interface TimelineSkeletonHeightProfile {
    compactRowPx: number;
    normalRowPx: number;
    tallRowPx: number;
    compactWeight: number;
    normalWeight: number;
    tallWeight: number;
}

export interface TimelineSkeletonRange {
    id: string;
    direction: TimelineSkeletonRangeDirection;
    reason: TimelineSkeletonRangeReason;
    status: TimelineSkeletonRangeStatus;
    cursorItemId: string | null;
    requestId: string | null;
    estimatedRows: TimelineSkeletonRowEstimate[];
    estimatedTotalHeight: number;
    createdAt: number;
    resolvedItems?: TimelineItemData[];
}

const MAX_VIEWPORT_FILL_ROW_MULTIPLIER = 8;

function seededRandom(seed: number): number {
    const x = Math.sin(seed * 9301 + 49297) * 49267;
    return x - Math.floor(x);
}

export const DEFAULT_SKELETON_HEIGHT_PROFILE: TimelineSkeletonHeightProfile = {
    compactRowPx: CHAT_SKELETON.compactRowPx,
    normalRowPx: CHAT_SKELETON.normalRowPx,
    tallRowPx: CHAT_SKELETON.tallRowPx,
    compactWeight: 0.45,
    normalWeight: 0.45,
    tallWeight: 0.10,
};

export function skeletonWidth(seed: number, slot: number): string {
    const r = seededRandom(seed * 7 + slot);
    if (r < 0.25) return "w-1/3";
    if (r < 0.5) return "w-1/2";
    if (r < 0.75) return "w-3/4";
    return "w-full max-w-md";
}

function normalizeProfile(profile: TimelineSkeletonHeightProfile): TimelineSkeletonHeightProfile {
    return {
        compactRowPx: Math.max(1, Math.round(profile.compactRowPx)),
        normalRowPx: Math.max(1, Math.round(profile.normalRowPx)),
        tallRowPx: Math.max(1, Math.round(profile.tallRowPx)),
        compactWeight: Math.max(0, profile.compactWeight),
        normalWeight: Math.max(0, profile.normalWeight),
        tallWeight: Math.max(0, profile.tallWeight),
    };
}

export function getSkeletonRowEstimate(
    seed: number,
    key = `skeleton-${seed}`,
    heightProfile: TimelineSkeletonHeightProfile = DEFAULT_SKELETON_HEIGHT_PROFILE,
): TimelineSkeletonRowEstimate {
    const profile = normalizeProfile(heightProfile);
    const totalWeight = profile.compactWeight + profile.normalWeight + profile.tallWeight || 1;
    const tallCutoff = profile.tallWeight / totalWeight;
    const normalCutoff = tallCutoff + (profile.normalWeight / totalWeight);
    const bucket = seededRandom(seed * 17 + 9);
    const mediaLike = bucket < tallCutoff;
    const normalLike = mediaLike || bucket < normalCutoff;
    const showSender = mediaLike || normalLike || seededRandom(seed * 13 + 3) < 0.25;
    const estimatedHeight = mediaLike
        ? profile.tallRowPx
        : normalLike
            ? profile.normalRowPx
            : profile.compactRowPx;

    return {
        key,
        seed,
        estimatedHeight,
        showSender,
        mediaLike,
    };
}

export function createSkeletonRange(params: {
    id: string;
    direction: TimelineSkeletonRangeDirection;
    reason: TimelineSkeletonRangeReason;
    status?: TimelineSkeletonRangeStatus;
    cursorItemId?: string | null;
    requestId?: string | null;
    rowCount?: number;
    minEstimatedHeightPx?: number;
    seedOffset?: number;
    heightProfile?: TimelineSkeletonHeightProfile;
}): TimelineSkeletonRange {
    const rowCount = Math.max(0, Math.round(params.rowCount ?? CHAT_SKELETON.pageRows));
    const seedOffset = params.seedOffset ?? 0;
    const minEstimatedHeight = Number.isFinite(params.minEstimatedHeightPx)
        ? Math.max(0, Math.ceil(params.minEstimatedHeightPx ?? 0))
        : 0;
    const heightProfile = normalizeProfile(params.heightProfile ?? DEFAULT_SKELETON_HEIGHT_PROFILE);
    const rowsNeededForMinimum = minEstimatedHeight > 0
        ? Math.ceil(minEstimatedHeight / heightProfile.compactRowPx)
        : 0;
    const maxViewportFillRows = CHAT_SKELETON.pageRows * MAX_VIEWPORT_FILL_ROW_MULTIPLIER;
    const maxRowCount = Math.max(rowCount, Math.min(rowsNeededForMinimum, maxViewportFillRows));
    const estimatedRows: TimelineSkeletonRowEstimate[] = [];
    let estimatedTotalHeight = 0;

    while (
        estimatedRows.length < rowCount
        || (estimatedTotalHeight < minEstimatedHeight && estimatedRows.length < maxRowCount)
    ) {
        const index = estimatedRows.length;
        const estimate = getSkeletonRowEstimate(
            seedOffset + index,
            `${params.id}-${index}`,
            heightProfile,
        );
        estimatedRows.push(estimate);
        estimatedTotalHeight += estimate.estimatedHeight;
    }

    return {
        id: params.id,
        direction: params.direction,
        reason: params.reason,
        status: params.status ?? "estimated",
        cursorItemId: params.cursorItemId ?? null,
        requestId: params.requestId ?? null,
        estimatedRows,
        estimatedTotalHeight,
        createdAt: Date.now(),
    };
}
