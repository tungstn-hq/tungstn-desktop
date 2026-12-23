export function resolveMasonryScroller(root: HTMLDivElement): HTMLDivElement | null {
    const directChild = root.firstElementChild;
    if (directChild instanceof HTMLDivElement) return directChild;

    const byTestId = root.querySelector('[data-testid="virtuoso-scroller"]');
    if (byTestId instanceof HTMLDivElement) return byTestId;

    const byDataAttr = root.querySelector("[data-virtuoso-scroller]");
    if (byDataAttr instanceof HTMLDivElement) return byDataAttr;

    return null;
}

export function resetMasonryScroll(root: HTMLDivElement | null) {
    if (!root) return;

    const scroller = resolveMasonryScroller(root);
    if (!scroller) return;

    scroller.scrollTop = 0;
}
