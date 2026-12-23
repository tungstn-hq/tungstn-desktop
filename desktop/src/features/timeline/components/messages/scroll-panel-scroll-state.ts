/*
Copyright 2024 New Vector Ltd.
Copyright 2015-2022 The Matrix.org Foundation C.I.C.

SPDX-License-Identifier: AGPL-3.0-only OR GPL-3.0-only OR LicenseRef-Element-Commercial
Tungstn uses the GPL-3.0-only option. See LICENSE and LICENSING.md at the
repository root for the selected license text and attribution.

Contains portions derived from Element Web's ScrollPanel state management
ported in scroll-panel.tsx (2026-05-30), extracted into this module on
2026-06-28 and extended with Tungstn viewport anchoring and room-switch timing.
*/

import {
    currentRoomSwitchIdentity,
    markRoomSwitchPhase,
} from "@/core/performance/room-switch-performance";
import {
    nextPagedListHeight,
    projectedScrollHeight,
    safeShrunkListHeight,
    trackedScrollTop,
    unclampedTrackedScrollTop,
    type ScrollPanelGeometrySnapshot,
} from "./scroll-panel-geometry";
import { firstScrollToken } from "./scroll-panel-model";
import { captureVisibleAnchor, placeViewportAnchor, type ViewportAnchorPurpose } from "./scroll-panel-anchors";

const BOTTOM_SCROLL_TARGET = Number.MAX_SAFE_INTEGER;

export interface TimelineScrollState {
    stuckAtBottom?: boolean;
    trackedNode?: HTMLElement;
    trackedScrollToken?: string;
    bottomOffset?: number;
    pixelOffset?: number;
    viewportAnchor?: {
        eventId: string;
        viewportOffset: number;
        scrollTop: number;
        threadRootId?: string;
        purpose: ViewportAnchorPurpose;
        awaitingNewer?: boolean;
    };
}

interface ScrollPanelScrollStateControllerOptions {
    clearActiveVisibleAnchor: () => void;
    getItemList: () => HTMLOListElement | null;
    getScrollIdlePromise: () => Promise<void> | null;
    getScrollNode: () => HTMLDivElement | null;
    isAtBottom: () => boolean;
    isUnmounted: () => boolean;
    shouldStickToBottom: () => boolean;
    updateActiveVisibleAnchor: () => void;
}

export class ScrollPanelScrollStateController {
    private heightUpdateGeneration = 0;
    private heightUpdateInProgress = false;
    private heightUpdateQueued = false;
    private listPadding: { node: HTMLOListElement; value: number } | null = null;
    private minListHeight = 0;
    private revision = 0;
    private scrollState: TimelineScrollState = {};

    public constructor(private readonly options: ScrollPanelScrollStateControllerOptions) {}

    public getScrollState(): TimelineScrollState {
        return this.scrollState;
    }

    public reset(startAtBottom: boolean): void {
        this.clearViewportAnchorSpacing();
        this.revision += 1;
        this.scrollState = {
            stuckAtBottom: startAtBottom,
        };
        this.minListHeight = 0;
        this.heightUpdateGeneration += 1;
        this.heightUpdateInProgress = false;
        this.heightUpdateQueued = false;
    }

    public scrollToBottom(): void {
        const scrollNode = this.options.getScrollNode();
        if (!scrollNode) return;
        this.clearViewportAnchorSpacing();
        // Avoid reading scrollHeight here: destination placement runs directly
        // after a row commit, when that read would synchronously flush layout.
        // Browsers clamp the oversized write to the exact current live edge.
        scrollNode.scrollTop = BOTTOM_SCROLL_TARGET;
        this.scrollState = { stuckAtBottom: true };
        this.options.clearActiveVisibleAnchor();
    }

    public scrollToToken(scrollToken: string, options: {
        offsetBase?: number;
        pixelOffset?: number;
        smooth?: boolean;
    } = {}): boolean {
        this.clearViewportAnchorSpacing();
        this.scrollState = {
            stuckAtBottom: false,
            trackedScrollToken: scrollToken,
        };
        const trackedNode = this.getTrackedNode();
        const scrollNode = this.options.getScrollNode();
        if (!trackedNode || !scrollNode) return false;

        const offsetBase = options.offsetBase ?? 0;
        const pixelOffset = options.pixelOffset ?? 0;
        const top = trackedNode.offsetTop - scrollNode.clientHeight * offsetBase + pixelOffset;
        if (options.smooth) {
            scrollNode.scrollTo({ top, behavior: "smooth" });
        } else {
            scrollNode.scrollTop = top;
        }
        this.saveScrollState();
        return true;
    }

    public scrollToTokenIfNeeded(scrollToken: string): boolean {
        const trackedNode = this.findNodeForToken(scrollToken);
        const scrollNode = this.options.getScrollNode();
        if (!trackedNode || !scrollNode) return false;

        const scrollRect = scrollNode.getBoundingClientRect();
        const trackedRect = trackedNode.getBoundingClientRect();
        if (trackedRect.top >= scrollRect.top && trackedRect.bottom <= scrollRect.bottom) return true;

        trackedNode.scrollIntoView({ block: "nearest", behavior: "instant" });
        this.saveScrollState();
        return true;
    }

    public restoreViewportAnchor(eventId: string, viewportOffset: number, purpose: ViewportAnchorPurpose): boolean {
        const row = this.findNodeForToken(eventId);
        const viewport = this.options.getScrollNode();
        if (!row || !viewport) return false;
        this.scrollState = {
            trackedNode: row,
            trackedScrollToken: eventId,
            viewportAnchor: { eventId, viewportOffset, scrollTop: viewport.scrollTop, threadRootId: row.dataset.timelineThreadRootId, purpose },
        };
        this.options.clearActiveVisibleAnchor();
        return this.maintainViewportAnchor();
    }

    public maintainViewportAnchor(purpose?: ViewportAnchorPurpose): boolean {
        this.releaseViewportAnchorOnScroll();
        const anchor = this.scrollState.viewportAnchor;
        if (!anchor) return false;
        if (purpose) anchor.purpose = purpose;
        let row = this.getTrackedNode();
        const viewport = this.options.getScrollNode();
        const list = this.options.getItemList();
        if (!row && anchor.threadRootId && list) {
            // A real root can replace the reply that represented it while the reader was parked.
            row = Array.from(list.children).find((node): node is HTMLElement =>
                node instanceof HTMLElement && node.dataset.timelineThreadRootId === anchor.threadRootId);
            if (row?.dataset.timelineRemoteEventId) {
                anchor.eventId = row.dataset.timelineRemoteEventId;
                this.scrollState.trackedScrollToken = anchor.eventId;
                this.scrollState.trackedNode = row;
            }
        }
        if (!row || !viewport || !list) {
            delete this.scrollState.viewportAnchor;
            this.clearViewportAnchorSpacing(true);
            return false;
        }
        const offset = placeViewportAnchor(viewport, list, row, anchor.viewportOffset, anchor.purpose);
        const atEnd = anchor.purpose === "reading" && this.options.isAtBottom();
        if (atEnd && this.options.shouldStickToBottom()) {
            this.scrollToBottom();
            return true;
        }
        anchor.scrollTop = viewport.scrollTop;
        if (anchor.purpose === "reading" && anchor.scrollTop === 0 && offset < anchor.viewportOffset) {
            anchor.viewportOffset = offset;
        }
        anchor.awaitingNewer = atEnd && offset - anchor.viewportOffset > 1;
        // A visible boundary can open for reading while the ordinary forward fill brings
        // in more messages. Keep its requested offset until layout can actually reach it.
        if (anchor.awaitingNewer) return offset < viewport.clientHeight && offset + row.getBoundingClientRect().height > 0;
        return Math.abs(offset - anchor.viewportOffset) <= 1;
    }

    public releaseViewportAnchorOnScroll(): void {
        const anchor = this.scrollState.viewportAnchor;
        const viewport = this.options.getScrollNode();
        if (!anchor || !viewport) return;
        // Layout can clamp our previous write as the list shrinks. A scroll elsewhere
        // belongs to the reader, including keyboard, touch and native scrollbar input.
        const expected = Math.min(anchor.scrollTop, Math.max(0, viewport.scrollHeight - viewport.clientHeight));
        if (Math.abs(viewport.scrollTop - expected) > 0.01) {
            delete this.scrollState.viewportAnchor;
            this.clearViewportAnchorSpacing(true);
        }
    }

    private clearViewportAnchorSpacing(preserveVisibleRow = false): void {
        const list = this.options.getItemList();
        if (!list || !(list.style.marginTop || list.style.marginBottom || list.style.top)) return;
        const viewport = this.options.getScrollNode();
        const visible = preserveVisibleRow ? captureVisibleAnchor(viewport, list) : null;
        list.style.marginTop = "";
        list.style.marginBottom = "";
        list.style.top = "";
        const row = visible && this.findNodeForToken(visible.scrollToken);
        if (row && viewport) {
            const currentTop = row.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
            viewport.scrollTop += currentTop - visible.top;
        }
    }

    public saveScrollState(): void {
        if (this.scrollState.viewportAnchor) return;
        const scrollNode = this.options.getScrollNode();
        if (!scrollNode) return;

        if (this.options.shouldStickToBottom() && this.options.isAtBottom()) {
            this.scrollState = { stuckAtBottom: true };
            this.options.clearActiveVisibleAnchor();
            return;
        }

        const viewportBottom = scrollNode.scrollHeight - (scrollNode.scrollTop + scrollNode.clientHeight);
        const messages = this.options.getItemList()?.children;
        if (!messages) return;

        let node: HTMLElement | null = null;
        for (let index = messages.length - 1; index >= 0; index -= 1) {
            const htmlMessage = messages[index] as HTMLElement;
            if (!htmlMessage.dataset.scrollTokens) continue;
            node = htmlMessage;
            if (this.topFromBottom(node) > viewportBottom) break;
        }

        if (!node) return;
        const scrollToken = firstScrollToken(node);
        const bottomOffset = this.topFromBottom(node);
        this.scrollState = {
            stuckAtBottom: false,
            trackedNode: node,
            trackedScrollToken: scrollToken,
            bottomOffset,
            pixelOffset: bottomOffset - viewportBottom,
        };
        this.options.updateActiveVisibleAnchor();
    }

    public updateHeightSync(revision = this.revision): void {
        if (this.options.isUnmounted() || revision !== this.revision) return;
        this.heightUpdateGeneration += 1;
        this.heightUpdateQueued = false;
        this.applyHeightUpdate();
    }

    public async restoreSavedScrollState({
        waitForScrollIdle = true,
    }: {
        waitForScrollIdle?: boolean;
    } = {}): Promise<void> {
        if (!waitForScrollIdle) {
            this.updateHeightSync();
            markRoomSwitchPhase("scroll-restored", currentRoomSwitchIdentity());
            return;
        }
        if (this.heightUpdateInProgress) {
            this.heightUpdateQueued = true;
            return;
        }

        const revision = this.revision;
        this.heightUpdateInProgress = true;
        try {
            let shouldWaitForScrollIdle = true;
            do {
                this.heightUpdateQueued = false;
                const generationBeforeWait = this.heightUpdateGeneration;
                await this.updateHeight({
                    generationBeforeWait,
                    revision,
                    waitForScrollIdle: shouldWaitForScrollIdle,
                });
                shouldWaitForScrollIdle = false;
            } while (
                this.heightUpdateQueued
                && revision === this.revision
                && !this.options.isUnmounted()
            );
        } finally {
            if (revision === this.revision) {
                this.heightUpdateInProgress = false;
            }
        }
        markRoomSwitchPhase("scroll-restored", currentRoomSwitchIdentity());
    }

    public async updateHeight({
        generationBeforeWait = this.heightUpdateGeneration,
        revision = this.revision,
        waitForScrollIdle = true,
    }: {
        generationBeforeWait?: number;
        revision?: number;
        waitForScrollIdle?: boolean;
    } = {}): Promise<void> {
        if (waitForScrollIdle) {
            const scrollIdlePromise = this.options.getScrollIdlePromise();
            if (scrollIdlePromise) {
                await scrollIdlePromise.catch(() => undefined);
                if (this.heightUpdateGeneration !== generationBeforeWait) return;
            }
        }
        if (this.options.isUnmounted() || revision !== this.revision) return;
        this.heightUpdateGeneration += 1;
        this.applyHeightUpdate();
    }

    private applyHeightUpdate(): void {
        const scrollNode = this.options.getScrollNode();
        const itemlist = this.options.getItemList();
        if (!scrollNode || !itemlist) return;

        performance.mark?.("tungstn:timeline:scroll-geometry-read-start");
        const geometry = this.readGeometry(scrollNode, itemlist);
        const trackedNode = this.scrollState.trackedScrollToken
            ? this.getTrackedNode()
            : undefined;
        const trackedOffsetTop = trackedNode?.offsetTop;
        performance.mark?.("tungstn:timeline:scroll-geometry-read-end");

        let nextListHeight = nextPagedListHeight(geometry);
        let nextScrollHeight = projectedScrollHeight(geometry, nextListHeight);
        let nextScrollTop: number | undefined;

        if (!this.scrollState.viewportAnchor && !this.scrollState.stuckAtBottom && trackedOffsetTop !== undefined) {
            const unclamped = unclampedTrackedScrollTop({
                currentListHeight: geometry.currentListHeight,
                nodeOffsetTop: trackedOffsetTop,
                pixelOffset: this.scrollState.pixelOffset ?? 0,
                projectedHeight: nextScrollHeight,
                viewportHeight: geometry.viewportHeight,
            });
            const safeListHeight = safeShrunkListHeight({
                candidateListHeight: nextListHeight,
                currentListHeight: geometry.currentListHeight,
                unclampedNextScrollTop: unclamped,
            });
            if (safeListHeight !== nextListHeight) {
                nextListHeight = safeListHeight;
                nextScrollHeight = projectedScrollHeight(geometry, nextListHeight);
                nextScrollTop = trackedScrollTop({
                    currentListHeight: geometry.currentListHeight,
                    nodeOffsetTop: trackedOffsetTop,
                    pixelOffset: this.scrollState.pixelOffset ?? 0,
                    projectedHeight: nextScrollHeight,
                    viewportHeight: geometry.viewportHeight,
                });
            } else {
                nextScrollTop = Math.max(0, unclamped);
            }
        }

        this.minListHeight = nextListHeight;
        const newHeight = `${this.getListHeight()}px`;

        performance.mark?.("tungstn:timeline:scroll-geometry-write-start");
        if (itemlist.style.height !== newHeight) {
            itemlist.style.height = newHeight;
        }
        if (this.scrollState.viewportAnchor) {
            // The height write can move rows inside this bottom-aligned list.
            this.maintainViewportAnchor();
        } else if (this.scrollState.stuckAtBottom) {
            // The height write may commit pending row layout beyond the earlier
            // estimate. Clamp to the actual edge so its scroll event cannot
            // accidentally turn latest-following into a history anchor.
            scrollNode.scrollTop = BOTTOM_SCROLL_TARGET;
            this.options.clearActiveVisibleAnchor();
        } else if (trackedOffsetTop !== undefined && nextScrollTop !== undefined) {
            if (scrollNode.scrollTop !== nextScrollTop) {
                scrollNode.scrollTop = nextScrollTop;
            }
            this.scrollState.bottomOffset = geometry.currentListHeight - trackedOffsetTop;
        }
        performance.mark?.("tungstn:timeline:scroll-geometry-write-end");
    }

    private readGeometry(
        scrollNode: HTMLDivElement,
        itemlist: HTMLOListElement,
    ): ScrollPanelGeometrySnapshot {
        return {
            contentHeight: this.getMessagesHeight(),
            currentListHeight: itemlist.clientHeight,
            scrollHeight: scrollNode.scrollHeight,
            viewportHeight: scrollNode.clientHeight,
        };
    }

    public getTrackedNode(): HTMLElement | undefined {
        if (!this.scrollState.trackedNode?.parentElement) {
            this.scrollState.trackedNode = this.scrollState.trackedScrollToken
                ? this.findNodeForToken(this.scrollState.trackedScrollToken) ?? undefined
                : undefined;
        }
        return this.scrollState.trackedNode;
    }

    public findNodeForToken(scrollToken: string): HTMLElement | null {
        const messages = this.options.getItemList()?.children;
        if (!messages) return null;

        for (let index = messages.length - 1; index >= 0; index -= 1) {
            const message = messages[index] as HTMLElement;
            if (message.dataset.scrollTokens?.split(",").includes(scrollToken)) {
                return message;
            }
        }
        return null;
    }

    public getListHeight(): number {
        return this.minListHeight;
    }

    public getMessagesHeight(): number {
        const itemlist = this.options.getItemList();
        const lastNode = itemlist?.lastElementChild as HTMLElement | null;
        const firstNodeTop = (itemlist?.firstElementChild as HTMLElement | null)?.offsetTop ?? 0;
        const lastNodeBottom = lastNode ? lastNode.offsetTop + lastNode.clientHeight : 0;
        const padding = this.getListPadding(itemlist);
        return lastNodeBottom - firstNodeTop + padding;
    }

    private getListPadding(itemlist: HTMLOListElement | null): number {
        if (!itemlist) return 0;
        if (this.listPadding?.node === itemlist) return this.listPadding.value;
        const style = getComputedStyle(itemlist);
        const value = (Number.parseFloat(style.paddingTop) || 0)
            + (Number.parseFloat(style.paddingBottom) || 0);
        this.listPadding = { node: itemlist, value };
        return value;
    }

    public topFromBottom(node: HTMLElement): number {
        const itemlist = this.options.getItemList();
        if (!itemlist) return -1;
        const listHeight = this.getListHeight() || itemlist.clientHeight;
        return listHeight - node.offsetTop;
    }
}
