const ANCHOR_RESTORE_EPSILON_PX = 1;

export interface VisibleScrollAnchor {
    scrollToken: string;
    top: number;
}

export interface ListDomSignature {
    childCount: number;
    firstNode: Element | null;
    firstToken: string | null;
    lastNode: Element | null;
    lastToken: string | null;
}

export function firstScrollToken(node: HTMLElement): string | undefined {
    return node.dataset.scrollTokens?.split(",")[0];
}

export function listDomSignaturesEqual(a: ListDomSignature | null, b: ListDomSignature): boolean {
    return Boolean(
        a
        && a.childCount === b.childCount
        && a.firstNode === b.firstNode
        && a.firstToken === b.firstToken
        && a.lastNode === b.lastNode
        && a.lastToken === b.lastToken,
    );
}

export function captureListDomSignature(children: HTMLCollection | undefined): ListDomSignature {
    const firstNode = children?.[0] ?? null;
    const lastNode = children && children.length > 0 ? children[children.length - 1] ?? null : null;
    return {
        childCount: children?.length ?? 0,
        firstNode,
        firstToken: firstNode instanceof HTMLElement ? firstScrollToken(firstNode) ?? null : null,
        lastNode,
        lastToken: lastNode instanceof HTMLElement ? firstScrollToken(lastNode) ?? null : null,
    };
}

export function markTimelinePerformance(name: string): void {
    performance.mark?.(`tungstn:timeline:${name}`);
}

export function isUnfillMarkerSafelyOutsideViewport({
    backwards,
    guardPx,
    markerBottom,
    markerTop,
    viewportBottom,
    viewportTop,
}: {
    backwards: boolean;
    guardPx: number;
    markerBottom: number;
    markerTop: number;
    viewportBottom: number;
    viewportTop: number;
}): boolean {
    if (backwards) {
        return markerBottom <= viewportTop - guardPx;
    }
    return markerTop >= viewportBottom + guardPx;
}

export function scrollDeltaForAnchorTop({
    anchorTop,
    currentTop,
    epsilonPx = ANCHOR_RESTORE_EPSILON_PX,
}: {
    anchorTop: number;
    currentTop: number;
    epsilonPx?: number;
}): number {
    const delta = currentTop - anchorTop;
    return Math.abs(delta) >= epsilonPx ? delta : 0;
}
