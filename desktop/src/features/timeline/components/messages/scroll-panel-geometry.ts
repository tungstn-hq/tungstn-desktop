const LIST_HEIGHT_PAGE_SIZE = 400;
const SHRINK_CLAMP_EPSILON_PX = 1;

export interface ScrollPanelGeometrySnapshot {
    contentHeight: number;
    currentListHeight: number;
    scrollHeight: number;
    viewportHeight: number;
}

export function nextPagedListHeight({
    contentHeight,
    viewportHeight,
}: Pick<ScrollPanelGeometrySnapshot, "contentHeight" | "viewportHeight">): number {
    if (contentHeight < viewportHeight) return viewportHeight;
    return Math.ceil(contentHeight / LIST_HEIGHT_PAGE_SIZE) * LIST_HEIGHT_PAGE_SIZE;
}

export function projectedScrollHeight(
    snapshot: ScrollPanelGeometrySnapshot,
    nextListHeight: number,
): number {
    // MessageList uses `flex-col justify-end` with an explicit height, so content
    // exceeding currentListHeight overflows upward into negative offsetTop without
    // increasing scrollHeight. The rendered list height before and after the write
    // is therefore currentListHeight and nextListHeight respectively.
    return Math.max(
        snapshot.viewportHeight,
        snapshot.scrollHeight + nextListHeight - snapshot.currentListHeight,
    );
}

export function unclampedTrackedScrollTop({
    currentListHeight,
    nodeOffsetTop,
    pixelOffset,
    projectedHeight,
    viewportHeight,
}: {
    currentListHeight: number;
    nodeOffsetTop: number;
    pixelOffset: number;
    projectedHeight: number;
    viewportHeight: number;
}): number {
    const nodeBottomOffset = currentListHeight - nodeOffsetTop;
    const viewportBottomOffset = nodeBottomOffset - pixelOffset;
    return projectedHeight - viewportHeight - viewportBottomOffset;
}

export function trackedScrollTop(options: {
    currentListHeight: number;
    nodeOffsetTop: number;
    pixelOffset: number;
    projectedHeight: number;
    viewportHeight: number;
}): number {
    return Math.max(0, unclampedTrackedScrollTop(options));
}

export function safeShrunkListHeight({
    candidateListHeight,
    currentListHeight,
    unclampedNextScrollTop,
}: {
    candidateListHeight: number;
    currentListHeight: number;
    unclampedNextScrollTop: number;
}): number {
    if (
        candidateListHeight >= currentListHeight
        || unclampedNextScrollTop >= -SHRINK_CLAMP_EPSILON_PX
    ) {
        return candidateListHeight;
    }
    const minHeightWithoutClamp = candidateListHeight - unclampedNextScrollTop;
    const pagedSafeHeight = Math.ceil(minHeightWithoutClamp / LIST_HEIGHT_PAGE_SIZE)
        * LIST_HEIGHT_PAGE_SIZE;
    return Math.min(currentListHeight, pagedSafeHeight);
}
