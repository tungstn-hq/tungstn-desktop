import { describe, expect, it, vi } from "vitest";
import { findVisibleRowRange, type VerticalBounds } from "./visible-row-range";

function fixedRows(count: number, height: number): VerticalBounds[] {
    return Array.from({ length: count }, (_, index) => ({
        top: index * height,
        bottom: (index + 1) * height,
    }));
}

describe("findVisibleRowRange", () => {
    it("returns a half-open range including partially visible rows", () => {
        const rows = fixedRows(10, 10);

        expect(findVisibleRowRange(rows.length, (index) => rows[index]!, {
            top: 15,
            bottom: 35,
        })).toEqual({ start: 1, end: 4 });
    });

    it("finds a small viewport without measuring the full history", () => {
        const rows = fixedRows(1_000, 10);
        const getBounds = vi.fn((index: number) => rows[index]!);

        expect(findVisibleRowRange(rows.length, getBounds, {
            top: 8_400,
            bottom: 8_500,
        })).toEqual({ start: 840, end: 850 });
        expect(getBounds.mock.calls.length).toBeLessThan(25);
    });

    it("returns an empty range outside the list or for an empty viewport", () => {
        const rows = fixedRows(3, 10);

        expect(findVisibleRowRange(rows.length, (index) => rows[index]!, {
            top: 40,
            bottom: 50,
        })).toEqual({ start: 3, end: 3 });
        expect(findVisibleRowRange(rows.length, (index) => rows[index]!, {
            top: 10,
            bottom: 10,
        })).toEqual({ start: 0, end: 0 });
    });
});
