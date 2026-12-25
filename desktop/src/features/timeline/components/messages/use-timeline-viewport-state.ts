import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { TimelineItemData } from "@/core/types";
import type { ScrollPanel } from "./scroll-panel";
import { findVisibleRowRange, type VerticalBounds } from "./visible-row-range";

export interface TimelineReadProgressTargets {
    fullyReadEventId: string | null;
    readReceiptEventId: string | null;
}

export interface VisibleReadProgressPredicates {
    acceptsFullyRead?: (eventId: string) => boolean;
    acceptsReadReceipt?: (eventId: string) => boolean;
}

export function visibleReadProgressTargets(
    scrollNode: HTMLElement,
    accepts?: ((eventId: string) => boolean) | VisibleReadProgressPredicates,
): TimelineReadProgressTargets {
    const acceptsFullyRead = typeof accepts === "function" ? accepts : accepts?.acceptsFullyRead;
    const acceptsReadReceipt = typeof accepts === "function" ? accepts : accepts?.acceptsReadReceipt;
    const viewport = scrollNode.getBoundingClientRect();
    const list = scrollNode.querySelector(".mx_RoomView_MessageList");
    const rows = list?.children;
    const boundsByIndex = new Map<number, VerticalBounds>();
    const boundsForRow = (index: number): VerticalBounds => {
        const cached = boundsByIndex.get(index);
        if (cached) return cached;
        const row = rows?.item(index);
        const bounds = row instanceof HTMLElement
            ? row.getBoundingClientRect()
            : { top: Number.NEGATIVE_INFINITY, bottom: Number.NEGATIVE_INFINITY };
        boundsByIndex.set(index, bounds);
        return bounds;
    };
    const visibleRange = findVisibleRowRange(rows?.length ?? 0, boundsForRow, viewport);
    const nextTargets: TimelineReadProgressTargets = {
        fullyReadEventId: null,
        readReceiptEventId: null,
    };
    for (let index = visibleRange.start; index < visibleRange.end; index += 1) {
        const row = rows?.item(index);
        if (!(row instanceof HTMLElement)) continue;
        const eventId = row.dataset.timelineRemoteEventId;
        if (!eventId) continue;
        if (
            row.dataset.timelineFullyReadMarkerEvent === "true"
            && (!acceptsFullyRead || acceptsFullyRead(eventId))
        ) {
            nextTargets.fullyReadEventId = eventId;
        }
        if (
            row.dataset.timelineReadReceiptEvent === "true"
            && (!acceptsReadReceipt || acceptsReadReceipt(eventId))
        ) {
            nextTargets.readReceiptEventId = eventId;
        }
    }
    return nextTargets;
}

function visibleTrackedEventIdsInScrollNode(
    scrollNode: HTMLElement,
    trackedEventIds: ReadonlySet<string>,
): ReadonlySet<string> | null {
    const viewport = scrollNode.getBoundingClientRect();
    if (viewport.bottom <= viewport.top) return null;
    const list = scrollNode.querySelector(".mx_RoomView_MessageList");
    const rows = list?.children;
    const boundsByIndex = new Map<number, VerticalBounds>();
    const boundsForRow = (index: number): VerticalBounds => {
        const cached = boundsByIndex.get(index);
        if (cached) return cached;
        const row = rows?.item(index);
        const bounds = row instanceof HTMLElement
            ? row.getBoundingClientRect()
            : { top: Number.NEGATIVE_INFINITY, bottom: Number.NEGATIVE_INFINITY };
        boundsByIndex.set(index, bounds);
        return bounds;
    };
    const visibleRange = findVisibleRowRange(rows?.length ?? 0, boundsForRow, viewport);
    const visible = new Set<string>();
    for (let index = visibleRange.start; index < visibleRange.end; index += 1) {
        const row = rows?.item(index);
        if (!(row instanceof HTMLElement)) continue;
        const eventId = row.dataset.timelineRemoteEventId;
        if (eventId && trackedEventIds.has(eventId)) visible.add(eventId);
    }
    return visible;
}

function sameOptionalSet(
    previous: ReadonlySet<string> | null,
    next: ReadonlySet<string> | null,
): boolean {
    if (previous === next) return true;
    if (!previous || !next || previous.size !== next.size) return false;
    for (const id of previous) {
        if (!next.has(id)) return false;
    }
    return true;
}

interface TrackedVisibilityMeasurement {
    measured: ReadonlySet<string>;
    visible: ReadonlySet<string>;
}

function sameTrackedMeasurement(
    previous: TrackedVisibilityMeasurement | null,
    next: TrackedVisibilityMeasurement | null,
): boolean {
    if (previous === next) return true;
    if (!previous || !next) return false;
    return sameOptionalSet(previous.measured, next.measured)
        && sameOptionalSet(previous.visible, next.visible);
}

function isReadMarkerStrictlyAboveViewport(
    scrollNode: HTMLElement | null | undefined,
): boolean {
    if (!scrollNode) return false;
    const viewport = scrollNode.getBoundingClientRect();
    if (viewport.bottom <= viewport.top) return false;
    const marker = scrollNode.querySelector<HTMLElement>('[data-timeline-read-marker="true"]');
    if (!marker) return false;
    const markerRect = marker.getBoundingClientRect();
    if (markerRect.top === 0 && markerRect.bottom === 0 && markerRect.height === 0) return false;
    return markerRect.bottom <= viewport.top;
}

interface TimelineViewportStateOptions {
    acceptsVisibleFullyRead?: (eventId: string) => boolean;
    eventsLength: number;
    isViewingHistory: boolean;
    items: TimelineItemData[];
    onViewportUpdated?: () => void;
    onVisibleFullyReadChange?: (eventId: string | null) => void;
    readMarkerKey?: string | null;
    scrollPanelRef: RefObject<ScrollPanel | null>;
    showStateEvents?: boolean;
    trackedEventIds?: ReadonlySet<string>;
}

export function useTimelineViewportState({
    acceptsVisibleFullyRead,
    eventsLength,
    isViewingHistory,
    items,
    onViewportUpdated,
    onVisibleFullyReadChange,
    readMarkerKey = null,
    scrollPanelRef,
    showStateEvents,
    trackedEventIds,
}: TimelineViewportStateOptions) {
    const viewportFrameRef = useRef<number | null>(null);
    const acceptsVisibleFullyReadRef = useRef(acceptsVisibleFullyRead);
    const onViewportUpdatedRef = useRef(onViewportUpdated);
    const trackedEventIdsRef = useRef(trackedEventIds);
    useLayoutEffect(() => {
        acceptsVisibleFullyReadRef.current = acceptsVisibleFullyRead;
        onViewportUpdatedRef.current = onViewportUpdated;
        trackedEventIdsRef.current = trackedEventIds;
    }, [acceptsVisibleFullyRead, onViewportUpdated, trackedEventIds]);
    const isFarFromBottomRef = useRef(false);
    const [isFarFromBottom, setIsFarFromBottom] = useState(false);
    const isReadMarkerAboveViewportRef = useRef(false);
    const [isReadMarkerAboveViewport, setIsReadMarkerAboveViewport] = useState(false);
    const trackedMeasurementRef = useRef<TrackedVisibilityMeasurement | null>(null);
    const [trackedMeasurement, setTrackedMeasurement] = useState<TrackedVisibilityMeasurement | null>(null);
    const resizeObserverRef = useRef<ResizeObserver | null>(null);
    const observedScrollNodeRef = useRef<HTMLElement | null>(null);
    const observedMessageListRef = useRef<Element | null>(null);

    const commitTrackedMeasurement = useCallback((
        scrollNode: HTMLElement | null | undefined,
        tracked: ReadonlySet<string> | undefined,
    ) => {
        const nextVisible = scrollNode && tracked && tracked.size > 0
            ? visibleTrackedEventIdsInScrollNode(scrollNode, tracked)
            : null;
        const nextMeasurement = nextVisible && tracked
            ? { measured: new Set(tracked), visible: nextVisible }
            : null;
        if (!sameTrackedMeasurement(trackedMeasurementRef.current, nextMeasurement)) {
            trackedMeasurementRef.current = nextMeasurement;
            setTrackedMeasurement(nextMeasurement);
        }
    }, []);

    const scheduleViewportStateUpdateRef = useRef<() => void>(() => {});
    const syncResizeObserver = useCallback((scrollNode: HTMLElement | null | undefined) => {
        if (typeof ResizeObserver !== "function") return;
        const target = scrollNode ?? null;
        const messageList = target?.querySelector(".mx_RoomView_MessageList") ?? null;
        if (
            observedScrollNodeRef.current === target
            && observedMessageListRef.current === messageList
        ) {
            return;
        }
        resizeObserverRef.current?.disconnect();
        observedScrollNodeRef.current = target;
        observedMessageListRef.current = messageList;
        if (!target) return;
        if (!resizeObserverRef.current) {
            resizeObserverRef.current = new ResizeObserver(() => {
                scheduleViewportStateUpdateRef.current();
            });
        }
        resizeObserverRef.current.observe(target);
        if (messageList && messageList !== target) {
            resizeObserverRef.current.observe(messageList);
        }
    }, []);

    const updateViewportState = useCallback(() => {
        viewportFrameRef.current = null;
        const scrollPanel = scrollPanelRef.current;
        const nextIsFarFromBottom = !(scrollPanel?.isAtBottom() ?? true);
        if (isFarFromBottomRef.current !== nextIsFarFromBottom) {
            isFarFromBottomRef.current = nextIsFarFromBottom;
            setIsFarFromBottom(nextIsFarFromBottom);
        }

        const scrollNode = scrollPanel?.getScrollNode();
        syncResizeObserver(scrollNode);
        commitTrackedMeasurement(scrollNode, trackedEventIdsRef.current);

        const nextReadMarkerAbove = isReadMarkerStrictlyAboveViewport(scrollNode);
        if (isReadMarkerAboveViewportRef.current !== nextReadMarkerAbove) {
            isReadMarkerAboveViewportRef.current = nextReadMarkerAbove;
            setIsReadMarkerAboveViewport(nextReadMarkerAbove);
        }

        if (onVisibleFullyReadChange) {
            if (!scrollNode) {
                onVisibleFullyReadChange(null);
            } else {
                const nextFullyRead = scrollNode.closest("[inert], [aria-hidden='true']")
                    ? null
                    : visibleReadProgressTargets(scrollNode, {
                        acceptsFullyRead: acceptsVisibleFullyReadRef.current,
                    }).fullyReadEventId;
                onVisibleFullyReadChange(nextFullyRead);
            }
        }

        onViewportUpdatedRef.current?.();
    }, [commitTrackedMeasurement, onVisibleFullyReadChange, scrollPanelRef, syncResizeObserver]);

    const scheduleViewportStateUpdate = useCallback(() => {
        if (viewportFrameRef.current !== null) return;
        viewportFrameRef.current = window.requestAnimationFrame(updateViewportState);
    }, [updateViewportState]);

    useLayoutEffect(() => {
        scheduleViewportStateUpdateRef.current = scheduleViewportStateUpdate;
    }, [scheduleViewportStateUpdate]);

    const markAtBottom = useCallback(() => {
        isFarFromBottomRef.current = false;
        setIsFarFromBottom(false);
    }, []);

    useLayoutEffect(() => {
        const previousMeasured = trackedMeasurementRef.current?.measured ?? null;
        const nextTracked = trackedEventIds && trackedEventIds.size > 0 ? trackedEventIds : null;
        if (sameOptionalSet(previousMeasured, nextTracked)) return;
        commitTrackedMeasurement(scrollPanelRef.current?.getScrollNode(), trackedEventIds);
    }, [commitTrackedMeasurement, scrollPanelRef, trackedEventIds]);

    useLayoutEffect(() => {
        // A changed consumer may have reopened its read gate after restoration.
        // Re-measure the current DOM instead of replaying pre-placement targets.
        if (viewportFrameRef.current !== null) window.cancelAnimationFrame(viewportFrameRef.current);
        viewportFrameRef.current = null;
        scheduleViewportStateUpdate();
    }, [onVisibleFullyReadChange, scheduleViewportStateUpdate]);

    useEffect(() => {
        syncResizeObserver(scrollPanelRef.current?.getScrollNode());
    });

    useEffect(() => {
        scheduleViewportStateUpdate();
    }, [eventsLength, isViewingHistory, items, readMarkerKey, showStateEvents, trackedEventIds, scheduleViewportStateUpdate]);

    const listenForWindowFocus = Boolean(onVisibleFullyReadChange || onViewportUpdated);
    useEffect(() => {
        if (!listenForWindowFocus) return;
        window.addEventListener("focus", scheduleViewportStateUpdate);
        document.addEventListener("visibilitychange", scheduleViewportStateUpdate);
        return () => {
            window.removeEventListener("focus", scheduleViewportStateUpdate);
            document.removeEventListener("visibilitychange", scheduleViewportStateUpdate);
        };
    }, [listenForWindowFocus, scheduleViewportStateUpdate]);

    useEffect(() => () => {
        if (viewportFrameRef.current !== null) {
            window.cancelAnimationFrame(viewportFrameRef.current);
            viewportFrameRef.current = null;
        }
        resizeObserverRef.current?.disconnect();
        resizeObserverRef.current = null;
        observedScrollNodeRef.current = null;
        observedMessageListRef.current = null;
    }, []);

    return {
        isFarFromBottom,
        isReadMarkerAboveViewport,
        markAtBottom,
        measuredTrackedEventIds: trackedMeasurement?.measured ?? null,
        scheduleViewportStateUpdate,
        visibleTrackedEventIds: trackedMeasurement?.visible ?? null,
    };
}
