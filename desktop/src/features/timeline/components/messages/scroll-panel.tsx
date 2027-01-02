/*
Copyright 2024 New Vector Ltd.
Copyright 2015-2022 The Matrix.org Foundation C.I.C.

SPDX-License-Identifier: AGPL-3.0-only OR GPL-3.0-only OR LicenseRef-Element-Commercial
Tungstn uses the GPL-3.0-only option. See LICENSE and LICENSING.md at the
repository root for the selected license text and attribution.

Ported from Element Web's ScrollPanel (2026-05-30) and adapted to Tungstn's
timeline tile renderer. Helper modules extracted on 2026-06-28 retain matching
upstream notices alongside this file. Tungstn-specific adaptations cover
dependency removal, React ref shape, local chat layout integration, helper
extraction, and window-cache/viewport anchor recovery.
*/

import React, { createRef, type ReactNode, type UIEvent } from "react";
import {
    captureVisibleAnchor,
    restoreVisibleAnchor,
    syncResizeObservedRows,
    type ViewportAnchorPurpose,
} from "./scroll-panel-anchors";
import {
    captureListDomSignature,
    listDomSignaturesEqual,
    markTimelinePerformance,
    type ListDomSignature,
    type VisibleScrollAnchor,
} from "./scroll-panel-model";
import { Timer } from "./scroll-panel-timer";
import { ScrollPanelPreventShrinkingController } from "./scroll-panel-prevent-shrinking";
import {
    ScrollPanelScrollStateController,
    type TimelineScrollState,
} from "./scroll-panel-scroll-state";
import { ScrollPanelShell } from "./scroll-panel-shell";
import type {
    ScrollPanelFillRequestContext,
    ScrollPanelFillTrigger,
    ScrollPanelHandle,
    ScrollPanelProps,
    ScrollToTokenOptions,
} from "./scroll-panel-types";
import { ScrollPanelUnfillController } from "./scroll-panel-unfill";

const UNPAGINATION_PADDING = 6000;
const SCROLL_IDLE_MS = 100;

const FILL_TRIGGER_PRIORITY: Record<ScrollPanelFillTrigger, number> = {
    update: 0,
    initial: 1,
    scroll: 2,
    manual: 3,
};

export type { TimelineScrollState } from "./scroll-panel-scroll-state";
export type {
    ScrollPanelFillRequestContext,
    ScrollPanelFillTrigger,
    ScrollPanelHandle,
    ScrollPanelProps,
    ScrollToTokenOptions,
} from "./scroll-panel-types";
export { isUnfillMarkerSafelyOutsideViewport, scrollDeltaForAnchorTop } from "./scroll-panel-model";

export class ScrollPanel extends React.Component<ScrollPanelProps> implements ScrollPanelHandle {
    private readonly pendingFillRequests: Record<"b" | "f", boolean | null> = {
        b: null,
        f: null,
    };

    private readonly itemlist = createRef<HTMLOListElement>();
    private unmounted = false;
    private scrollTimeout?: Timer;
    private isFilling = false;
    private queuedFillTrigger: ScrollPanelFillTrigger | null = null;
    private hasSettledInitialFill = false;
    private hasReportedViewportReady = false;
    private readonly preventShrinkingController = new ScrollPanelPreventShrinkingController();
    private readonly scrollStateController: ScrollPanelScrollStateController;
    private readonly unfillController: ScrollPanelUnfillController;
    private divScroll: HTMLDivElement | null = null;
    private activeVisibleAnchor: VisibleScrollAnchor | null = null;
    private resizeObserver: ResizeObserver | null = null;
    private rowListObserver: MutationObserver | null = null;
    private observedResizeNodes = new Set<HTMLElement>();
    private listDomSignature: ListDomSignature | null = null;
    private postUpdateScrollCheckFrame: number | null = null;
    private scrollMaintenanceGeneration = 0;

    public constructor(props: ScrollPanelProps) {
        super(props);
        this.scrollStateController = new ScrollPanelScrollStateController({
            clearActiveVisibleAnchor: () => this.clearActiveVisibleAnchor(),
            getItemList: () => this.itemlist.current,
            getScrollIdlePromise: () => this.scrollTimeout?.isRunning()
                ? this.scrollTimeout.finished()
                : null,
            getScrollNode: () => this.getScrollNode(),
            isAtBottom: () => this.isAtBottom(),
            isUnmounted: () => this.unmounted,
            shouldStickToBottom: () => this.props.stickyBottom ?? true,
            updateActiveVisibleAnchor: () => this.updateActiveVisibleAnchor(),
        });
        this.unfillController = new ScrollPanelUnfillController({
            findNodeForToken: (scrollToken) => this.findNodeForToken(scrollToken),
            getExcessHeight: (backwards) => this.getExcessHeight(backwards),
            getItemList: () => this.itemlist.current,
            getScrollIdlePromise: () => this.scrollTimeout?.isRunning()
                ? this.scrollTimeout.finished()
                : null,
            getScrollNode: () => this.getScrollNode(),
            isUnmounted: () => this.unmounted,
            onUnfillRequest: () => this.props.onUnfillRequest,
        });
        this.resetScrollState();
    }

    public override componentDidMount(): void {
        this.unmounted = false;
        window.addEventListener("resize", this.onResize);
        this.installResizeObserver();
        this.syncResizeObservedRows();
        this.listDomSignature = this.captureListDomSignature();
        if (this.props.fillEnabled !== false) {
            this.maybeNotifyViewportReady();
        }
        void this.checkScroll();
    }

    public override componentDidUpdate(previousProps: ScrollPanelProps): void {
        const nextSignature = this.captureListDomSignature();
        const listChanged = !listDomSignaturesEqual(this.listDomSignature, nextSignature);
        this.listDomSignature = nextSignature;
        const scrollPolicyChanged =
            previousProps.stickyBottom !== this.props.stickyBottom
            || previousProps.startAtBottom !== this.props.startAtBottom;
        const presentationGenerationChanged =
            previousProps.presentationGeneration !== this.props.presentationGeneration;
        if (presentationGenerationChanged) {
            this.hasSettledInitialFill = false;
            this.hasReportedViewportReady = false;
        }
        const fillPolicyChanged = previousProps.fillEnabled !== this.props.fillEnabled
            || presentationGenerationChanged;

        if (!listChanged && !scrollPolicyChanged && !fillPolicyChanged) return;

        if (listChanged) {
            if (this.postUpdateScrollCheckFrame !== null) {
                window.cancelAnimationFrame(this.postUpdateScrollCheckFrame);
                this.postUpdateScrollCheckFrame = null;
            }
            this.reconcileListUpdateSync("component-update");
            if (this.props.fillEnabled !== false) {
                this.maybeNotifyViewportReady();
            }
            void this.schedulePostPaintFillCheck();
            return;
        }

        if (fillPolicyChanged && this.props.fillEnabled !== false) {
            this.maybeNotifyViewportReady();
        }
        this.schedulePostUpdateScrollCheck();
    }

    public override componentWillUnmount(): void {
        this.unmounted = true;
        this.scrollMaintenanceGeneration += 1;
        window.removeEventListener("resize", this.onResize);
        this.unfillController.dispose();
        if (this.postUpdateScrollCheckFrame !== null) {
            window.cancelAnimationFrame(this.postUpdateScrollCheckFrame);
            this.postUpdateScrollCheckFrame = null;
        }
        this.resizeObserver?.disconnect();
        this.resizeObserver = null;
        this.rowListObserver?.disconnect();
        this.observedResizeNodes.clear();
        this.divScroll = null;
    }

    private onScroll = (event: UIEvent<HTMLDivElement>): void => {
        this.scrollTimeout?.restart();
        this.scrollStateController.releaseViewportAnchorOnScroll();
        this.saveScrollState();
        this.updatePreventShrinking();
        this.props.onScroll?.(event);
        void this.checkFillState(0, "scroll");
    };

    private onResize = (): void => {
        void this.checkScroll();
        this.restoreActiveVisibleAnchor("resize");
        if (this.preventShrinkingController.hasState()) {
            this.preventShrinking();
        }
    };

    private async checkScroll(isFromPropsUpdate = false): Promise<void> {
        if (this.unmounted) return;
        const generation = ++this.scrollMaintenanceGeneration;
        await this.restoreSavedScrollState({ waitForScrollIdle: !isFromPropsUpdate });
        await this.waitForNextPaint();
        if (this.unmounted || generation !== this.scrollMaintenanceGeneration) return;
        await this.checkFillState(0, "update");
    }

    private async schedulePostPaintFillCheck(): Promise<void> {
        if (this.unmounted) return;
        const generation = ++this.scrollMaintenanceGeneration;
        await this.waitForNextPaint();
        if (this.unmounted || generation !== this.scrollMaintenanceGeneration) return;
        await this.checkFillState(0, "update");
    }

    private reconcileListUpdateSync(reason: string): void {
        if (this.unmounted) return;
        this.scrollStateController.updateHeightSync();
        this.updatePreventShrinking();
        this.syncResizeObservedRows();
        if (!this.getScrollState().stuckAtBottom) {
            this.restoreActiveVisibleAnchor(reason);
        }
    }

    public reconcileHeightAndAnchorSync(reason = "sync"): void {
        if (this.unmounted) return;
        this.scrollStateController.updateHeightSync();
        if (!this.getScrollState().stuckAtBottom) {
            this.restoreActiveVisibleAnchor(reason);
        }
    }

    private waitForNextPaint(): Promise<void> {
        return new Promise((resolve) => {
            window.requestAnimationFrame(() => {
                window.setTimeout(resolve, 0);
            });
        });
    }

    private schedulePostUpdateScrollCheck(): void {
        if (this.postUpdateScrollCheckFrame !== null) return;
        this.postUpdateScrollCheckFrame = window.requestAnimationFrame(() => {
            this.postUpdateScrollCheckFrame = null;
            if (this.unmounted) return;
            void this.checkScroll(true);
            this.updatePreventShrinking();
            this.syncResizeObservedRows();
            this.restoreActiveVisibleAnchor("component-update");
        });
    }

    private captureListDomSignature(): ListDomSignature {
        return captureListDomSignature(this.itemlist.current?.children);
    }

    public isAtBottom = (): boolean => {
        const scrollNode = this.getScrollNode();
        if (!scrollNode) return true;
        return scrollNode.scrollHeight - (scrollNode.scrollTop + scrollNode.clientHeight) <= 1;
    };

    private getExcessHeight(backwards: boolean): number {
        const scrollNode = this.requireScrollNode();
        const contentHeight = this.getMessagesHeight();
        const listHeight = this.getListHeight();
        const clippedHeight = contentHeight - listHeight;
        const unclippedScrollTop = scrollNode.scrollTop + clippedHeight;

        if (backwards) {
            return unclippedScrollTop - scrollNode.clientHeight - UNPAGINATION_PADDING;
        }
        return contentHeight - (unclippedScrollTop + 2 * scrollNode.clientHeight) - UNPAGINATION_PADDING;
    }

    private measureContentRows(): { hasContent: boolean; rowsHeight: number; matchesFullList: boolean } {
        const itemlist = this.itemlist.current;
        const children = itemlist?.children;
        if (!itemlist || !children || children.length === 0) {
            return { hasContent: false, rowsHeight: 0, matchesFullList: false };
        }
        let firstContent: HTMLElement | null = null;
        let lastContent: HTMLElement | null = null;
        for (let index = 0; index < children.length; index += 1) {
            const child = children[index];
            if (!(child instanceof HTMLElement)) continue;
            const tokens = child.dataset.scrollTokens;
            if (tokens === "pagination:top" || tokens === "pagination:bottom") continue;
            if (child.dataset.timelineLoadOlder !== undefined) continue;
            if (!firstContent) firstContent = child;
            lastContent = child;
        }
        if (!firstContent || !lastContent) {
            return { hasContent: false, rowsHeight: 0, matchesFullList: false };
        }
        return {
            hasContent: true,
            rowsHeight: lastContent.offsetTop + lastContent.clientHeight - firstContent.offsetTop,
            matchesFullList:
                firstContent === itemlist.firstElementChild
                && lastContent === itemlist.lastElementChild,
        };
    }

    private isViewportFilled(): boolean {
        const scrollNode = this.getScrollNode();
        if (!scrollNode) return false;
        const { hasContent, rowsHeight, matchesFullList } = this.measureContentRows();
        if (!hasContent) return false;
        const viewportHeight = scrollNode.clientHeight;
        if (viewportHeight <= 0) return false;
        if (rowsHeight > 0) {
            const contentHeight = matchesFullList ? this.getMessagesHeight() : rowsHeight;
            return contentHeight >= viewportHeight && scrollNode.scrollHeight >= viewportHeight;
        }
        return scrollNode.scrollHeight >= viewportHeight;
    }

    private maybeNotifyViewportReady(): void {
        if (this.unmounted || this.hasReportedViewportReady || this.props.fillEnabled === false) return;
        if (!this.isViewportFilled()) return;
        this.hasReportedViewportReady = true;
        this.props.onViewportReady?.();
    }

    private resolveFillTrigger(requestedTrigger: ScrollPanelFillTrigger): ScrollPanelFillTrigger {
        if (requestedTrigger === "manual") return "manual";
        if (!this.hasSettledInitialFill) return "initial";
        return requestedTrigger;
    }

    private queueFillTrigger(trigger: ScrollPanelFillTrigger): void {
        if (
            this.queuedFillTrigger === null
            || FILL_TRIGGER_PRIORITY[trigger] > FILL_TRIGGER_PRIORITY[this.queuedFillTrigger]
        ) {
            this.queuedFillTrigger = trigger;
        }
    }

    public requestFill = async (backwards: boolean): Promise<void> => {
        if (this.unmounted || this.props.fillEnabled === false) return;
        if (!this.getScrollNode()) return;
        await this.maybeFill(0, backwards, "manual");
    };

    public checkFillState = async (
        depth = 0,
        triggerOrIsFromPropsUpdate: ScrollPanelFillTrigger | boolean = "update",
    ): Promise<void> => {
        if (this.unmounted || this.props.fillEnabled === false) return;
        const scrollNode = this.getScrollNode();
        if (!scrollNode) return;

        let requestedTrigger: ScrollPanelFillTrigger;
        if (typeof triggerOrIsFromPropsUpdate === "boolean") {
            requestedTrigger = triggerOrIsFromPropsUpdate ? "update" : "scroll";
        } else {
            requestedTrigger = triggerOrIsFromPropsUpdate;
        }
        const trigger = this.resolveFillTrigger(requestedTrigger);

        const isFirstCall = depth === 0;
        if (isFirstCall) {
            if (this.isFilling) {
                this.queueFillTrigger(trigger);
                return;
            }
            this.isFilling = true;
        }

        let succeeded = false;
        try {
            let firstTile = this.itemlist.current?.firstElementChild as HTMLElement | undefined;
            if (firstTile && firstTile.offsetTop < 0) {
                this.reconcileHeightAndAnchorSync("fill-reconcile");
                firstTile = this.itemlist.current?.firstElementChild as HTMLElement | undefined;
            }
            this.maybeNotifyViewportReady();
            const fillPromises: Promise<void>[] = [];
            const effectiveScrollTop = this.getScrollState().stuckAtBottom
                ? Math.max(0, scrollNode.scrollHeight - scrollNode.clientHeight)
                : scrollNode.scrollTop;

            if (!firstTile || effectiveScrollTop - Math.max(0, firstTile.offsetTop) < scrollNode.clientHeight) {
                fillPromises.push(this.maybeFill(depth, true, trigger));
            }
            if (scrollNode.scrollHeight - scrollNode.scrollTop < scrollNode.clientHeight * 2) {
                fillPromises.push(this.maybeFill(depth, false, trigger));
            }

            if (fillPromises.length > 0) {
                await Promise.all(fillPromises);
            }
            succeeded = true;
        } finally {
            if (isFirstCall) {
                this.isFilling = false;
                if (!succeeded) {
                    this.queuedFillTrigger = null;
                }
            }
        }

        if (!isFirstCall) return;

        if (this.queuedFillTrigger !== null) {
            const nextTrigger = this.queuedFillTrigger;
            this.queuedFillTrigger = null;
            await this.checkFillState(0, nextTrigger);
            return;
        }

        if (!this.unmounted && !this.pendingFillRequests.b && !this.pendingFillRequests.f) {
            this.hasSettledInitialFill = true;
            if (!this.hasReportedViewportReady) {
                this.hasReportedViewportReady = true;
                this.props.onViewportReady?.();
            }
            this.props.onFillStateSettled?.();
        }
    };

    private captureVisibleAnchor(): VisibleScrollAnchor | null {
        return captureVisibleAnchor(this.getScrollNode(), this.itemlist.current, this.props.threadRootId);
    }

    private updateActiveVisibleAnchor(): void {
        if (!this.getScrollState().viewportAnchor) this.activeVisibleAnchor = this.captureVisibleAnchor();
    }

    private clearActiveVisibleAnchor(): void {
        this.activeVisibleAnchor = null;
    }

    private restoreActiveVisibleAnchor(reason: string): void {
        if (this.scrollStateController.maintainViewportAnchor()) return;
        restoreVisibleAnchor({
            anchor: this.activeVisibleAnchor,
            clearActiveVisibleAnchor: () => this.clearActiveVisibleAnchor(),
            findNodeForToken: (scrollToken) => this.findNodeForToken(scrollToken),
            reason,
            saveScrollState: () => this.saveScrollState(),
            scrollNode: this.getScrollNode(),
        });
    }

    private installResizeObserver(): void {
        if (typeof ResizeObserver !== "function" || this.resizeObserver) return;
        this.resizeObserver = new ResizeObserver((entries) => {
            const state = this.getScrollState();
            // A growing composer can move the live edge without resizing any row.
            // Ignore notifications from our own list-height writes.
            if (!state.viewportAnchor && entries.length && entries.every(
                ({ target }) => target === this.itemlist.current || (target === this.divScroll && !state.stuckAtBottom),
            )) return;
            if (state.stuckAtBottom) {
                this.scrollStateController.updateHeightSync();
            } else {
                this.reconcileHeightAndAnchorSync("row-resize");
            }
        });
        if (this.divScroll) this.resizeObserver.observe(this.divScroll);
        const list = this.itemlist.current;
        if (list) {
            this.resizeObserver.observe(list);
            // React may replace an interior row while both ends and the height of
            // the list stay the same. Observe its replacement before it expands.
            this.rowListObserver = new MutationObserver(() => {
                this.syncResizeObservedRows();
                if (!this.getScrollState().viewportAnchor) return;
                this.scrollStateController.maintainViewportAnchor();
            });
            this.rowListObserver.observe(list, { childList: true });
        }
    }

    private syncResizeObservedRows(): void {
        this.observedResizeNodes = syncResizeObservedRows(
            this.resizeObserver,
            this.itemlist.current,
            this.observedResizeNodes,
        );
    }

    private maybeFill(
        depth: number,
        backwards: boolean,
        trigger: ScrollPanelFillTrigger = "update",
    ): Promise<void> {
        const dir = backwards ? "b" : "f";
        const performanceDirection = backwards ? "prepend" : "append";
        if (this.pendingFillRequests[dir]) return Promise.resolve();

        this.pendingFillRequests[dir] = true;
        this.saveScrollState();
        if (!this.scrollStateController.getScrollState().stuckAtBottom) {
            this.updateActiveVisibleAnchor();
        }
        if (this.activeVisibleAnchor) {
            markTimelinePerformance(`${performanceDirection}-anchor-capture`);
        }

        const context: ScrollPanelFillRequestContext = { backwards, depth, trigger };
        return new Promise<void>((resolve) => window.setTimeout(resolve, 1))
            .then(() => {
                markTimelinePerformance(`${performanceDirection}-request-start`);
                return this.props.onFillRequest?.(backwards, context) ?? false;
            })
            .finally(() => {
                this.pendingFillRequests[dir] = false;
            })
            .then(async (hasMoreResults) => {
                if (this.unmounted) return;
                markTimelinePerformance(`${performanceDirection}-render-complete`);
                this.syncResizeObservedRows();
                await this.restoreSavedScrollState({ waitForScrollIdle: false });
                if (this.unmounted) return;
                this.restoreActiveVisibleAnchor(`${performanceDirection}-render`);
                this.saveScrollState();
                this.unfillController.check(!backwards);
                if (hasMoreResults) {
                    await this.waitForNextPaint();
                    if (this.unmounted) return undefined;
                    return this.checkFillState(depth + 1, trigger);
                }
                return undefined;
            });
    }

    public getScrollState = (): TimelineScrollState => this.scrollStateController.getScrollState();

    public resetScrollState = (): void => {
        this.scrollStateController.reset(this.props.startAtBottom ?? true);
        this.scrollTimeout = new Timer(SCROLL_IDLE_MS);
    };

    public scrollToBottom = (): void => {
        this.scrollStateController.scrollToBottom();
    };

    public restoreViewportAnchor = (token: string, viewportOffset: number, purpose: ViewportAnchorPurpose = "reading"): boolean =>
        this.scrollStateController.restoreViewportAnchor(token, viewportOffset, purpose);

    public resumeReading = (): void => {
        this.scrollStateController.maintainViewportAnchor("reading");
    };

    public scrollToToken = (scrollToken: string, options: ScrollToTokenOptions = {}): boolean => {
        return this.scrollStateController.scrollToToken(scrollToken, options);
    };

    public scrollToTokenIfNeeded = (scrollToken: string): boolean => {
        return this.scrollStateController.scrollToTokenIfNeeded(scrollToken);
    };

    private saveScrollState(): void {
        this.scrollStateController.saveScrollState();
    }

    private async restoreSavedScrollState({
        waitForScrollIdle = true,
    }: {
        waitForScrollIdle?: boolean;
    } = {}): Promise<void> {
        await this.scrollStateController.restoreSavedScrollState({ waitForScrollIdle });
    }

    private findNodeForToken(scrollToken: string): HTMLElement | null {
        return this.scrollStateController.findNodeForToken(scrollToken);
    }

    private getListHeight(): number {
        return this.scrollStateController.getListHeight();
    }

    private getMessagesHeight(): number {
        return this.scrollStateController.getMessagesHeight();
    }

    public getScrollNode = (): HTMLDivElement | null => this.divScroll;

    private requireScrollNode(): HTMLDivElement {
        if (!this.divScroll) {
            throw new Error("ScrollPanel.getScrollNode called before scroll ref collected");
        }
        return this.divScroll;
    }

    private collectScroll = (divScroll: HTMLDivElement | null): void => {
        this.divScroll = divScroll;
    };

    public preventShrinking = (): void => {
        this.preventShrinkingController.preventShrinking(this.itemlist.current);
    };

    public clearPreventShrinking = (): void => {
        this.preventShrinkingController.clearPreventShrinking(this.itemlist.current);
    };

    public updatePreventShrinking = (): void => {
        this.preventShrinkingController.updatePreventShrinking({
            messageList: this.itemlist.current,
            scrollNode: this.getScrollNode(),
            scrollState: this.scrollStateController.getScrollState(),
        });
    };

    public override render(): ReactNode {
        return (
            <ScrollPanelShell
                className={this.props.className}
                collectScroll={this.collectScroll}
                fixedChildren={this.props.fixedChildren}
                itemListRef={this.itemlist}
                listClassName={this.props.listClassName}
                onScroll={this.onScroll}
                style={this.props.style}
            >
                {this.props.children}
            </ScrollPanelShell>
        );
    }
}
