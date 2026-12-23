import { describe, expect, it } from "vitest";
import {
    nextPagedListHeight,
    projectedScrollHeight,
    safeShrunkListHeight,
    trackedScrollTop,
    unclampedTrackedScrollTop,
} from "./scroll-panel-geometry";

describe("scroll panel geometry", () => {
    it("uses the viewport for short timelines and pages longer timelines", () => {
        expect(nextPagedListHeight({ contentHeight: 300, viewportHeight: 500 })).toBe(500);
        expect(nextPagedListHeight({ contentHeight: 801, viewportHeight: 500 })).toBe(1_200);
    });

    it("projects scroll height from currentListHeight without double-counting upward overflow", () => {
        // Content exceeding currentListHeight overflows upward in flex-col justify-end
        // and does not increase scrollHeight before the list-height write.
        expect(projectedScrollHeight({
            contentHeight: 900,
            currentListHeight: 800,
            scrollHeight: 800,
            viewportHeight: 500,
        }, 1_200)).toBe(1_200);

        expect(projectedScrollHeight({
            contentHeight: 4_945,
            currentListHeight: 4_800,
            scrollHeight: 4_800,
            viewportHeight: 666,
        }, 5_200)).toBe(5_200);

        // Extra wrapper padding (such as preventShrinking) is preserved across growth.
        expect(projectedScrollHeight({
            contentHeight: 900,
            currentListHeight: 800,
            scrollHeight: 900,
            viewportHeight: 500,
        }, 1_200)).toBe(1_300);

        // Bottom unfill shrinks scrollHeight by the exact list-height delta.
        expect(projectedScrollHeight({
            contentHeight: 5_000,
            currentListHeight: 12_000,
            scrollHeight: 12_000,
            viewportHeight: 666,
        }, 5_200)).toBe(5_200);
    });

    it("preserves a tracked row's viewport offset after list growth including upward overflow", () => {
        expect(trackedScrollTop({
            currentListHeight: 800,
            nodeOffsetTop: 500,
            pixelOffset: 100,
            projectedHeight: 1_300,
            viewportHeight: 500,
        })).toBe(600);

        // Live DevTools regression: msg=4945, curOl=4800, delta=145 -> nextOl=5200.
        // Using currentListHeight=4800 avoids the -2*delta error (which yielded 110 instead of 400).
        expect(trackedScrollTop({
            currentListHeight: 4_800,
            nodeOffsetTop: 200,
            pixelOffset: 466,
            projectedHeight: 5_200,
            viewportHeight: 666,
        })).toBe(400);
    });

    it("prevents top shrinks from clamping scrollTop to zero while allowing bottom unfill shrinks", () => {
        expect(unclampedTrackedScrollTop({
            currentListHeight: 5_200,
            nodeOffsetTop: 420,
            pixelOffset: 396,
            projectedHeight: 4_800,
            viewportHeight: 666,
        })).toBe(-250);

        // Top spinner unmount near top (scrollTop=150 or 0) would clamp and snap upward.
        expect(safeShrunkListHeight({
            candidateListHeight: 4_800,
            currentListHeight: 5_200,
            unclampedNextScrollTop: -250,
        })).toBe(5_200);
        expect(safeShrunkListHeight({
            candidateListHeight: 4_800,
            currentListHeight: 5_200,
            unclampedNextScrollTop: -400,
        })).toBe(5_200);

        // Once scrolled down enough to absorb the shrink, reclaim the full 400px page.
        expect(safeShrunkListHeight({
            candidateListHeight: 4_800,
            currentListHeight: 5_200,
            unclampedNextScrollTop: 100,
        })).toBe(4_800);

        // Subpixel rounding noise within 1px still shrinks cleanly.
        expect(safeShrunkListHeight({
            candidateListHeight: 4_800,
            currentListHeight: 5_200,
            unclampedNextScrollTop: -0.5,
        })).toBe(4_800);

        // Bottom unfill shrinks cleanly in full when unclamped scrollTop stays >= 0.
        expect(safeShrunkListHeight({
            candidateListHeight: 5_200,
            currentListHeight: 12_000,
            unclampedNextScrollTop: 1_800,
        })).toBe(5_200);

        // Partial clamp on a large bottom unfill reclaims pages down to the safe page boundary.
        expect(safeShrunkListHeight({
            candidateListHeight: 5_200,
            currentListHeight: 12_000,
            unclampedNextScrollTop: -30,
        })).toBe(5_600);

        // Expansions are never altered.
        expect(safeShrunkListHeight({
            candidateListHeight: 5_200,
            currentListHeight: 4_800,
            unclampedNextScrollTop: -50,
        })).toBe(5_200);
    });
});
