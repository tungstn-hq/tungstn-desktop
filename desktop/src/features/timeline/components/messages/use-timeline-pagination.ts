import {
    useCallback,
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
    type RefObject,
} from "react";
import type { TimelineItemData, TimelinePaginationReason } from "@/core/types";
import { CHAT_SCROLL } from "./message-list.constants";
import type { ScrollPanel, ScrollPanelFillRequestContext, ScrollPanelFillTrigger } from "./scroll-panel";
import {
    canTriggerFill,
    captureVisibleTimelineSnapshot,
    createInitialFillGate,
    hasVisibleTimelineProgress,
    isBackwardFillPaused,
    observeFillGateScroll,
    paginationReasonForTrigger,
    resolveFillGateAfterPagination,
    type FillDirectionGate,
    type ViewportScrollObservation,
} from "./timeline-fill-policy";
import { createTimelinePresentationCommitSignal } from "./timeline-presentation-commit-signal";

export type TimelinePaginator = (
    clientId: string,
    roomId: string,
    options?: {
        reason?: TimelinePaginationReason;
        minSkeletonHeightPx?: number;
        includeStateEvents?: boolean;
    },
) => Promise<void | boolean>;

interface UseTimelinePaginationOptions {
    clientId: string;
    hitEnd: boolean;
    hitStart: boolean;
    allowForwardFill: boolean;
    enabled: boolean;
    serialize: boolean;
    items: TimelineItemData[];
    showStateEvents: boolean;
    ignoredUserIds?: ReadonlySet<string>;
    presentationGeneration: number;
    paginateBackward: TimelinePaginator;
    paginateForward: TimelinePaginator;
    roomId: string;
    scrollPanelRef: RefObject<ScrollPanel | null>;
    unpaginateAroundScrollToken: (
        clientId: string,
        roomId: string,
        backwards: boolean,
        scrollToken: string,
    ) => void;
    viewKey: string;
}

function paginationSkeletonMinHeight(scrollPanel: ScrollPanel | null): number | undefined {
    const scrollNode = scrollPanel?.getScrollNode();
    if (!(scrollNode instanceof HTMLElement)) return undefined;

    const viewportHeight = Math.ceil(scrollNode.clientHeight);
    if (viewportHeight <= 0) return undefined;
    return viewportHeight + CHAT_SCROLL.paginateThresholdPx;
}

function measureViewportScrollObservation(
    scrollPanel: ScrollPanel | null,
): ViewportScrollObservation {
    const scrollNode = scrollPanel?.getScrollNode();
    if (!scrollPanel || !scrollNode) {
        return {
            isAtBottom: true,
            inBackwardTriggerZone: true,
            inForwardTriggerZone: true,
        };
    }
    const isAtBottom = scrollPanel.isAtBottom();
    const list = scrollNode.querySelector<HTMLElement>(".mx_RoomView_MessageList")
        ?? scrollNode.querySelector<HTMLElement>("ol");
    const firstTile = list?.firstElementChild as HTMLElement | null;
    const effectiveScrollTop = scrollPanel.getScrollState().stuckAtBottom
        ? Math.max(0, scrollNode.scrollHeight - scrollNode.clientHeight)
        : scrollNode.scrollTop;
    const inBackwardTriggerZone = !firstTile
        || effectiveScrollTop - Math.max(0, firstTile.offsetTop) < scrollNode.clientHeight;
    const inForwardTriggerZone =
        scrollNode.scrollHeight - scrollNode.scrollTop < scrollNode.clientHeight * 2;
    return {
        isAtBottom,
        inBackwardTriggerZone,
        inForwardTriggerZone,
    };
}

export function useTimelinePagination({
    clientId,
    hitEnd,
    hitStart,
    allowForwardFill,
    enabled,
    serialize,
    items,
    showStateEvents,
    ignoredUserIds,
    presentationGeneration,
    paginateBackward,
    paginateForward,
    roomId,
    scrollPanelRef,
    unpaginateAroundScrollToken,
    viewKey,
}: UseTimelinePaginationOptions) {
    const presentationKey = `${presentationGeneration}:${viewKey}`;
    const ignoredUsersKey = useMemo(() => {
        if (!ignoredUserIds || ignoredUserIds.size === 0) return "";
        return Array.from(ignoredUserIds).sort().join("\0");
    }, [ignoredUserIds]);
    const state = useRef({
        hitStart,
        hitEnd,
        allowForwardFill,
        enabled,
        viewKey,
        presentationKey,
        items,
        showStateEvents,
        ignoredUserIds,
    });
    state.current = {
        hitStart,
        hitEnd,
        allowForwardFill,
        enabled,
        viewKey,
        presentationKey,
        items,
        showStateEvents,
        ignoredUserIds,
    };
    const backwardGateRef = useRef<FillDirectionGate>(createInitialFillGate());
    const forwardGateRef = useRef<FillDirectionGate>(createInitialFillGate());
    const [backwardFillPaused, setBackwardFillPaused] = useState(false);
    const inFlight = useRef<Promise<void | boolean> | null>(null);
    const presentationCommitSignal = useMemo(createTimelinePresentationCommitSignal, []);

    const syncBackwardPausedState = useCallback(() => {
        const nextPaused = isBackwardFillPaused(
            backwardGateRef.current,
            state.current.hitStart,
            scrollPanelRef.current?.getScrollNode(),
        );
        setBackwardFillPaused((current) => (current === nextPaused ? current : nextPaused));
    }, [scrollPanelRef]);

    useLayoutEffect(() => {
        backwardGateRef.current = createInitialFillGate();
        forwardGateRef.current = createInitialFillGate();
        setBackwardFillPaused(false);
    }, [ignoredUsersKey, presentationKey, showStateEvents]);

    useLayoutEffect(() => {
        if (hitStart) {
            backwardGateRef.current = createInitialFillGate();
            setBackwardFillPaused(false);
        }
    }, [hitStart]);

    useLayoutEffect(() => {
        if (hitEnd) {
            forwardGateRef.current = createInitialFillGate();
        }
    }, [hitEnd]);

    useLayoutEffect(() => {
        presentationCommitSignal.markCommitted();
        syncBackwardPausedState();
    }, [items, presentationCommitSignal, syncBackwardPausedState, viewKey]);

    useEffect(() => () => presentationCommitSignal.dispose(), [presentationCommitSignal]);

    const observeViewportScroll = useCallback(() => {
        const observation = measureViewportScrollObservation(scrollPanelRef.current);
        backwardGateRef.current = observeFillGateScroll(
            backwardGateRef.current,
            observation,
            true,
        );
        forwardGateRef.current = observeFillGateScroll(
            forwardGateRef.current,
            observation,
            false,
        );
        syncBackwardPausedState();
    }, [scrollPanelRef, syncBackwardPausedState]);

    const requestManualBackwardFill = useCallback(() => {
        void scrollPanelRef.current?.requestFill(true);
    }, [scrollPanelRef]);

    const handleFillRequest = useCallback(async (
        backwards: boolean,
        context?: ScrollPanelFillRequestContext,
    ) => {
        const trigger: ScrollPanelFillTrigger = context?.trigger ?? "scroll";
        const canFill = () => {
            const current = state.current;
            return current.enabled
                && current.presentationKey === presentationKey
                && (backwards ? !current.hitStart : current.allowForwardFill && !current.hitEnd);
        };
        if (!clientId || !canFill()) return false;
        const gateRef = backwards ? backwardGateRef : forwardGateRef;
        if (!canTriggerFill(gateRef.current, trigger)) {
            if (backwards) syncBackwardPausedState();
            return false;
        }
        if (serialize && inFlight.current) {
            await inFlight.current;
            return canFill() && canTriggerFill(gateRef.current, trigger);
        }
        const load = async () => {
            const beforeState = state.current;
            const beforeCommit = presentationCommitSignal.snapshot();
            const beforeVisible = captureVisibleTimelineSnapshot(
                beforeState.items,
                beforeState.showStateEvents,
                beforeState.ignoredUserIds,
            );
            const paginate = backwards ? paginateBackward : paginateForward;
            const result = await paginate(clientId, roomId, {
                reason: paginationReasonForTrigger(trigger),
                minSkeletonHeightPx: paginationSkeletonMinHeight(scrollPanelRef.current),
                includeStateEvents: beforeState.showStateEvents,
            });
            if (state.current.presentationKey !== presentationKey) return false;
            if (result === false) {
                const hitBoundaryNow = backwards
                    ? state.current.hitStart
                    : state.current.hitEnd;
                const transition = resolveFillGateAfterPagination({
                    gate: gateRef.current,
                    trigger,
                    hitBoundary: hitBoundaryNow,
                    paginatorContinued: false,
                    visibleProgress: false,
                });
                gateRef.current = transition.gate;
                if (backwards) syncBackwardPausedState();
                return false;
            }
            await presentationCommitSignal.waitForCommitAfter(beforeCommit);
            if (state.current.presentationKey !== presentationKey) return false;
            const afterState = state.current;
            const hitBoundaryNow = backwards ? afterState.hitStart : afterState.hitEnd;
            const afterVisible = captureVisibleTimelineSnapshot(
                afterState.items,
                afterState.showStateEvents,
                afterState.ignoredUserIds,
            );
            const visibleProgress = hasVisibleTimelineProgress(
                beforeVisible,
                afterVisible,
                backwards,
            );
            const transition = resolveFillGateAfterPagination({
                gate: gateRef.current,
                trigger,
                hitBoundary: hitBoundaryNow,
                paginatorContinued: true,
                visibleProgress,
            });
            gateRef.current = transition.gate;
            if (backwards) syncBackwardPausedState();
            return transition.continueFilling && canFill();
        };
        const request = load();
        if (serialize) inFlight.current = request;
        try {
            return await request;
        } finally {
            if (inFlight.current === request) inFlight.current = null;
        }
    }, [
        clientId,
        paginateBackward,
        paginateForward,
        presentationCommitSignal,
        presentationKey,
        roomId,
        scrollPanelRef,
        serialize,
        syncBackwardPausedState,
    ]);

    const handleUnfillRequest = useCallback((backwards: boolean, scrollToken: string) => {
        if (!clientId) return;
        unpaginateAroundScrollToken(clientId, roomId, backwards, scrollToken);
    }, [clientId, roomId, unpaginateAroundScrollToken]);

    return {
        backwardFillPaused,
        handleFillRequest,
        handleUnfillRequest,
        observeViewportScroll,
        requestManualBackwardFill,
    };
}
