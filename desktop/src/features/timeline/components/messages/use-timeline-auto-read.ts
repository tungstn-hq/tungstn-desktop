import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import type { TimelineEventData, TimelineItemData } from "@/core/types";
import type { ScrollPanel } from "./scroll-panel";
import {
    visibleReadProgressTargets,
    type TimelineReadProgressTargets,
} from "./use-timeline-viewport-state";
import type { VerticalBounds } from "./visible-row-range";

export const TIMELINE_AUTO_READ_DWELL_MS = 350;

const TAIL_EDGE_TOLERANCE_PX = 2;
const EXTRA_TALL_VIEWPORT_RATIO = 0.75;
const EXTRA_TALL_MIN_OVERLAP_PX = 80;

export function isElementObscuredForReading(scrollNode: HTMLElement): boolean {
    return Boolean(scrollNode.closest("[inert], [aria-hidden='true']"));
}

export function isWindowActiveForAutoRead(isWindowFocused: boolean): boolean {
    if (typeof document === "undefined") return false;
    return isWindowFocused && document.visibilityState === "visible" && document.hasFocus();
}

export function findLastRenderedRemoteEventRow(scrollNode: HTMLElement): HTMLElement | null {
    const list = scrollNode.querySelector(".mx_RoomView_MessageList");
    const rows = list?.children;
    if (!rows || rows.length === 0) return null;
    for (let index = rows.length - 1; index >= 0; index -= 1) {
        const row = rows.item(index);
        if (row instanceof HTMLElement && row.dataset.timelineRemoteEventId) {
            return row;
        }
    }
    return null;
}

/**
 * Returns true only when the tail row is genuinely visible in the viewport —
 * rejecting 1px slivers peeking behind bottom overlays or at the top edge.
 */
export function isTailRowGenuinelyVisible(
    lastRowRect: VerticalBounds,
    viewport: VerticalBounds,
): boolean {
    const viewportHeight = viewport.bottom - viewport.top;
    if (viewportHeight <= 0) return false;
    const rowHeight = lastRowRect.bottom - lastRowRect.top;
    if (rowHeight <= 0) return false;

    const overlap = Math.min(lastRowRect.bottom, viewport.bottom) - Math.max(lastRowRect.top, viewport.top);
    if (overlap <= 0) return false;

    if (
        lastRowRect.bottom <= viewport.bottom + TAIL_EDGE_TOLERANCE_PX
        && lastRowRect.top >= viewport.top - TAIL_EDGE_TOLERANCE_PX
    ) {
        return true;
    }

    if (rowHeight > viewportHeight * EXTRA_TALL_VIEWPORT_RATIO) {
        return overlap >= Math.min(rowHeight * 0.5, EXTRA_TALL_MIN_OVERLAP_PX);
    }

    if (lastRowRect.bottom <= viewport.bottom + TAIL_EDGE_TOLERANCE_PX) {
        return overlap >= Math.min(rowHeight * 0.5, EXTRA_TALL_MIN_OVERLAP_PX);
    }

    return false;
}

export interface AutoReadMeasurement extends TimelineReadProgressTargets {
    tailEventId: string;
}

export function measureAutoReadEligibility({
    scrollNode,
    isWindowFocused,
    eventById,
    threadRootId,
    confirmedThreadReadIds,
}: {
    scrollNode: HTMLElement;
    isWindowFocused: boolean;
    eventById: ReadonlyMap<string, TimelineEventData>;
    threadRootId?: string;
    confirmedThreadReadIds?: ReadonlySet<string>;
}): AutoReadMeasurement | null {
    if (!isWindowActiveForAutoRead(isWindowFocused)) return null;
    if (isElementObscuredForReading(scrollNode)) return null;

    const lastRow = findLastRenderedRemoteEventRow(scrollNode);
    const tailEventId = lastRow?.dataset.timelineRemoteEventId;
    if (!lastRow || !tailEventId) return null;

    const viewport = scrollNode.getBoundingClientRect();
    const lastRowRect = lastRow.getBoundingClientRect();
    if (!isTailRowGenuinelyVisible(lastRowRect, viewport)) return null;

    const targets = visibleReadProgressTargets(scrollNode, {
        acceptsFullyRead: (id) => {
            if (threadRootId) return false;
            const row = eventById.get(id);
            return Boolean(row?.is_remote && !row.thread_root_event_id && row.content.type !== "Encrypted");
        },
        acceptsReadReceipt: (id) => {
            const row = eventById.get(id);
            if (!row?.is_remote || row.is_redacted || row.content.type === "Encrypted") return false;
            return threadRootId
                ? Boolean(confirmedThreadReadIds?.has(id) && (id === threadRootId || row.thread_root_event_id === threadRootId))
                : !row.thread_root_event_id;
        },
    });

    return {
        ...targets,
        tailEventId,
    };
}

export interface UseTimelineAutoReadOptions {
    enabled: boolean;
    isWindowFocused: boolean;
    onAutoRead?: (targets: TimelineReadProgressTargets) => void | Promise<boolean | void>;
    onVisibleFullyReadChange?: (eventId: string | null) => void;
    scrollPanelRef: RefObject<ScrollPanel | null>;
    scopeKey: string;
    eventById: ReadonlyMap<string, TimelineEventData>;
    items: TimelineItemData[];
    eventsLength: number;
    showStateEvents?: boolean;
    threadRootId?: string;
    confirmedThreadReadIds?: ReadonlySet<string>;
    dwellMs?: number;
}

export function useTimelineAutoRead({
    enabled,
    isWindowFocused,
    onAutoRead,
    onVisibleFullyReadChange,
    scrollPanelRef,
    scopeKey,
    eventById,
    items,
    eventsLength,
    showStateEvents,
    threadRootId,
    confirmedThreadReadIds,
    dwellMs = TIMELINE_AUTO_READ_DWELL_MS,
}: UseTimelineAutoReadOptions) {
    const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const lastDispatchedReceiptIdRef = useRef<string | null>(null);
    const dispatchGenerationRef = useRef(0);
    const ancestorObserverRef = useRef<MutationObserver | null>(null);
    const observedScrollNodeRef = useRef<HTMLElement | null>(null);
    const evaluateAutoReadRef = useRef<() => void>(() => {});

    const latestRef = useRef({
        enabled,
        isWindowFocused,
        onAutoRead,
        onVisibleFullyReadChange,
        eventById,
        threadRootId,
        confirmedThreadReadIds,
        dwellMs,
    });
    useLayoutEffect(() => {
        latestRef.current = {
            enabled,
            isWindowFocused,
            onAutoRead,
            onVisibleFullyReadChange,
            eventById,
            threadRootId,
            confirmedThreadReadIds,
            dwellMs,
        };
    }, [
        confirmedThreadReadIds,
        dwellMs,
        enabled,
        eventById,
        isWindowFocused,
        onAutoRead,
        onVisibleFullyReadChange,
        threadRootId,
    ]);

    const cancelTimer = useCallback(() => {
        if (timerRef.current !== null) {
            clearTimeout(timerRef.current);
            timerRef.current = null;
        }
    }, []);

    const syncAncestorObserver = useCallback((scrollNode: HTMLElement | null | undefined) => {
        if (typeof MutationObserver !== "function") return;
        const target = scrollNode ?? null;
        if (observedScrollNodeRef.current === target) return;
        ancestorObserverRef.current?.disconnect();
        observedScrollNodeRef.current = target;
        if (!target) return;
        if (!ancestorObserverRef.current) {
            ancestorObserverRef.current = new MutationObserver(() => {
                const currentScrollNode = scrollPanelRef.current?.getScrollNode();
                if (!currentScrollNode || isElementObscuredForReading(currentScrollNode)) {
                    cancelTimer();
                } else {
                    evaluateAutoReadRef.current();
                }
            });
        }
        let current: HTMLElement | null = target;
        while (current) {
            ancestorObserverRef.current.observe(current, {
                attributes: true,
                attributeFilter: ["inert", "aria-hidden"],
            });
            current = current.parentElement;
        }
    }, [cancelTimer, scrollPanelRef]);

    const measureCurrent = useCallback((): AutoReadMeasurement | null => {
        const current = latestRef.current;
        const scrollNode = scrollPanelRef.current?.getScrollNode();
        syncAncestorObserver(scrollNode);
        if (!current.enabled || !current.onAutoRead || !scrollNode) return null;
        return measureAutoReadEligibility({
            scrollNode,
            isWindowFocused: current.isWindowFocused,
            eventById: current.eventById,
            threadRootId: current.threadRootId,
            confirmedThreadReadIds: current.confirmedThreadReadIds,
        });
    }, [scrollPanelRef, syncAncestorObserver]);

    const evaluateAutoRead = useCallback(() => {
        const eligibility = measureCurrent();
        if (!eligibility || !eligibility.readReceiptEventId) {
            cancelTimer();
            return;
        }
        if (eligibility.readReceiptEventId === lastDispatchedReceiptIdRef.current) {
            cancelTimer();
            return;
        }
        // Do not reset an already-running dwell timer merely because another
        // live message arrived while already sitting at the live tail.
        if (timerRef.current !== null) return;

        timerRef.current = setTimeout(() => {
            timerRef.current = null;
            const fresh = measureCurrent();
            if (!fresh || !fresh.readReceiptEventId) return;
            const targetReceiptId = fresh.readReceiptEventId;
            if (targetReceiptId === lastDispatchedReceiptIdRef.current) return;
            const generation = dispatchGenerationRef.current;
            lastDispatchedReceiptIdRef.current = targetReceiptId;
            if (fresh.fullyReadEventId) {
                latestRef.current.onVisibleFullyReadChange?.(fresh.fullyReadEventId);
            }
            const result = latestRef.current.onAutoRead?.({
                fullyReadEventId: null,
                readReceiptEventId: targetReceiptId,
            });
            if (result && typeof (result as PromiseLike<boolean | void>).then === "function") {
                const clearIfMatchingFailure = () => {
                    if (
                        dispatchGenerationRef.current === generation
                        && lastDispatchedReceiptIdRef.current === targetReceiptId
                    ) {
                        lastDispatchedReceiptIdRef.current = null;
                    }
                };
                void Promise.resolve(result).then(
                    (ok) => {
                        if (ok === false) clearIfMatchingFailure();
                    },
                    clearIfMatchingFailure,
                );
            }
        }, latestRef.current.dwellMs);
    }, [cancelTimer, measureCurrent]);

    const cancelAutoReadIfOutOfView = useCallback(() => {
        if (timerRef.current === null) return;
        const eligibility = measureCurrent();
        if (!eligibility || !eligibility.readReceiptEventId) {
            cancelTimer();
        }
    }, [cancelTimer, measureCurrent]);

    useLayoutEffect(() => {
        evaluateAutoReadRef.current = evaluateAutoRead;
    }, [evaluateAutoRead]);

    useEffect(() => {
        syncAncestorObserver(scrollPanelRef.current?.getScrollNode());
    });

    useEffect(() => () => {
        ancestorObserverRef.current?.disconnect();
        ancestorObserverRef.current = null;
        observedScrollNodeRef.current = null;
    }, []);

    // Cancel immediately and reset dispatched state on scope or consumer change.
    useLayoutEffect(() => {
        cancelTimer();
        dispatchGenerationRef.current += 1;
        lastDispatchedReceiptIdRef.current = null;
        return cancelTimer;
    }, [cancelTimer, scopeKey, onAutoRead]);

    // Cancel immediately when enabled or window focus drops.
    useLayoutEffect(() => {
        if (!enabled || !isWindowFocused) {
            cancelTimer();
        }
    }, [cancelTimer, enabled, isWindowFocused]);

    // Re-evaluate reactively whenever eligibility, items, decryption state, or
    // display settings change.
    useEffect(() => {
        evaluateAutoRead();
    }, [
        confirmedThreadReadIds,
        enabled,
        evaluateAutoRead,
        eventById,
        eventsLength,
        isWindowFocused,
        items,
        onAutoRead,
        scopeKey,
        showStateEvents,
        threadRootId,
    ]);

    // Cancel synchronously on blur or visibility hide; re-evaluate on restore.
    useEffect(() => {
        const handleBlur = () => {
            cancelTimer();
        };
        const handleFocus = () => {
            evaluateAutoRead();
        };
        const handleVisibilityChange = () => {
            if (document.visibilityState !== "visible") {
                cancelTimer();
            } else {
                evaluateAutoRead();
            }
        };
        window.addEventListener("blur", handleBlur);
        window.addEventListener("focus", handleFocus);
        document.addEventListener("visibilitychange", handleVisibilityChange);
        return () => {
            window.removeEventListener("blur", handleBlur);
            window.removeEventListener("focus", handleFocus);
            document.removeEventListener("visibilitychange", handleVisibilityChange);
        };
    }, [cancelTimer, evaluateAutoRead]);

    return {
        evaluateAutoRead,
        cancelAutoReadIfOutOfView,
    };
}
