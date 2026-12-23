import {
    firstScrollToken,
    markTimelinePerformance,
    scrollDeltaForAnchorTop,
    type VisibleScrollAnchor,
} from "./scroll-panel-model";

export type ViewportAnchorPurpose = "reading" | "parked";

export function placeViewportAnchor(
    viewport: HTMLElement, list: HTMLElement, row: HTMLElement, viewportOffset: number, purpose: ViewportAnchorPurpose,
): number {
    const offset = () => row.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
    const currentOffset = offset();
    const delta = currentOffset - viewportOffset;
    if (Math.abs(delta) < 0.01 && (purpose === "parked" || !(list.style.marginTop || list.style.marginBottom))) return currentOffset;

    // The room parked behind a thread keeps its exact coordinates even if the
    // list shrinks. A saved reading position uses the room's real scroll range.
    const previousInset = Number.parseFloat(list.style.marginTop) || 0;
    const previousFraction = Number.parseFloat(list.style.top) || 0;
    const desired = viewport.scrollTop + delta - previousInset - previousFraction;
    const leadingInset = purpose === "parked" ? Math.max(0, -desired) : 0;
    list.style.marginTop = leadingInset ? `${leadingInset}px` : "";
    list.style.marginBottom = "";
    const end = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
    const target = purpose === "parked" ? desired + leadingInset : Math.max(0, Math.min(desired, end));
    if (target > end) list.style.marginBottom = `${Math.ceil(target - end)}px`;
    viewport.scrollTop = target;
    // Chromium rounds scrollTop to device pixels. Keep a partially clipped row visible.
    const remainder = viewport.scrollTop - target;
    list.style.top = Math.abs(remainder) < 1 && remainder !== 0 ? `${remainder}px` : "";
    return offset();
}

export function captureVisibleAnchor(
    scrollNode: HTMLDivElement | null,
    itemlist: HTMLOListElement | null,
    threadRootId?: string,
): VisibleScrollAnchor | null {
    if (!scrollNode || !itemlist) return null;

    const viewport = scrollNode.getBoundingClientRect();
    let fallback: VisibleScrollAnchor | null = null;

    for (const child of itemlist.children) {
        if (!(child instanceof HTMLElement)) continue;
        const scrollToken = firstScrollToken(child);
        if (!scrollToken) continue;

        const rect = child.getBoundingClientRect();
        if (rect.bottom <= viewport.top) continue;
        if (rect.top >= viewport.bottom) break;

        const anchor = { scrollToken, top: rect.top - viewport.top };
        if (child.dataset.timelineItemId || child.dataset.timelineRemoteEventId) {
            // A detached original stays first while older replies are inserted below it.
            if (threadRootId && child.dataset.timelineRemoteEventId === threadRootId) {
                fallback = anchor;
                continue;
            }
            return anchor;
        }
        fallback ??= anchor;
    }

    return fallback;
}

export function restoreVisibleAnchor({
    anchor,
    clearActiveVisibleAnchor,
    findNodeForToken,
    reason,
    saveScrollState,
    scrollNode,
}: {
    anchor: VisibleScrollAnchor | null;
    clearActiveVisibleAnchor: () => void;
    findNodeForToken: (scrollToken: string) => HTMLElement | null;
    reason: string;
    saveScrollState: () => void;
    scrollNode: HTMLDivElement | null;
}): void {
    if (!anchor) return;
    const anchorNode = findNodeForToken(anchor.scrollToken);
    if (!scrollNode || !anchorNode) {
        clearActiveVisibleAnchor();
        return;
    }

    const viewportTop = scrollNode.getBoundingClientRect().top;
    const topDelta = scrollDeltaForAnchorTop({
        anchorTop: anchor.top,
        currentTop: anchorNode.getBoundingClientRect().top - viewportTop,
    });
    if (topDelta !== 0) {
        markTimelinePerformance(`anchor-restore:${reason}`);
        scrollNode.scrollTop += topDelta;
        // Scrolling by the measured delta restores the node to anchor.top by
        // definition. Reading its rect again here would force layout directly
        // after the scroll write.
    }
    saveScrollState();
}

export function syncResizeObservedRows(
    observer: ResizeObserver | null,
    itemlist: HTMLOListElement | null,
    observedResizeNodes: Set<HTMLElement>,
): Set<HTMLElement> {
    if (!observer || !itemlist) return observedResizeNodes;

    const nextNodes = new Set<HTMLElement>();
    for (const child of itemlist.children) {
        if (!(child instanceof HTMLElement)) continue;
        if (!child.dataset.scrollTokens) continue;
        nextNodes.add(child);
        if (!observedResizeNodes.has(child)) {
            observer.observe(child);
        }
    }

    for (const node of observedResizeNodes) {
        if (nextNodes.has(node)) continue;
        observer.unobserve(node);
    }
    return nextNodes;
}
