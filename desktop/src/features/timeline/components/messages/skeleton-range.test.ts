import { describe, expect, it } from "vitest";
import { CHAT_SKELETON } from "./message-list.constants";
import {
    createSkeletonRange,
    type TimelineSkeletonHeightProfile,
} from "./skeleton-range";

const COMPACT_ONLY_PROFILE: TimelineSkeletonHeightProfile = {
    compactRowPx: CHAT_SKELETON.compactRowPx,
    normalRowPx: CHAT_SKELETON.normalRowPx,
    tallRowPx: CHAT_SKELETON.tallRowPx,
    compactWeight: 1,
    normalWeight: 0,
    tallWeight: 0,
};

describe("createSkeletonRange", () => {
    it("adds rows until the estimated height covers the requested minimum", () => {
        const minEstimatedHeightPx = CHAT_SKELETON.compactRowPx * 6;
        const range = createSkeletonRange({
            id: "range",
            direction: "before",
            reason: "fast-wheel",
            rowCount: 2,
            minEstimatedHeightPx,
            heightProfile: COMPACT_ONLY_PROFILE,
        });

        expect(range.estimatedRows).toHaveLength(6);
        expect(range.estimatedTotalHeight).toBe(minEstimatedHeightPx);
    });

    it("caps minimum-height fill rows", () => {
        const range = createSkeletonRange({
            id: "range",
            direction: "before",
            reason: "fast-wheel",
            rowCount: 2,
            minEstimatedHeightPx: Number.MAX_SAFE_INTEGER,
            heightProfile: COMPACT_ONLY_PROFILE,
        });

        expect(range.estimatedRows).toHaveLength(CHAT_SKELETON.pageRows * 8);
    });
});
