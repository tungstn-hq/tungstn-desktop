export interface VerticalBounds {
    top: number;
    bottom: number;
}

export interface VisibleRowRange {
    start: number;
    end: number;
}

/**
 * Finds the half-open range of vertically visible rows in an ordered list.
 * Bounds are read lazily so callers only measure O(log n + visible) rows.
 */
export function findVisibleRowRange(
    rowCount: number,
    getBounds: (index: number) => VerticalBounds,
    viewport: VerticalBounds,
): VisibleRowRange {
    if (rowCount <= 0 || viewport.bottom <= viewport.top) {
        return { start: 0, end: 0 };
    }

    let low = 0;
    let high = rowCount;
    while (low < high) {
        const middle = low + Math.floor((high - low) / 2);
        if (getBounds(middle).bottom <= viewport.top) {
            low = middle + 1;
        } else {
            high = middle;
        }
    }

    const start = low;
    let end = start;
    while (end < rowCount && getBounds(end).top < viewport.bottom) {
        end += 1;
    }
    return { start, end };
}
