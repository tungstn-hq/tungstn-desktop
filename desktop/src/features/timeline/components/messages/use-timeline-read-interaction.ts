import { useCallback, useLayoutEffect, useRef, type HTMLAttributes, type RefObject } from "react";
import type { TimelineEventData } from "@/core/types";
import type { ScrollPanel } from "./scroll-panel";
import { visibleReadProgressTargets, type TimelineReadProgressTargets } from "./use-timeline-viewport-state";

const navigationKeys = new Set(["ArrowDown", "ArrowUp", "PageDown", "PageUp", "Home", "End", " "]);
const controls = "button, a, input, textarea, [role=button], [role=menuitem], [contenteditable=true]";

export function useTimelineReadInteraction({ report, scrollPanelRef, viewKey, eventById, threadRootId, confirmedThreadReadIds, isWindowFocused = true }: {
    report?: (targets: TimelineReadProgressTargets) => void | Promise<boolean | void>;
    scrollPanelRef: RefObject<ScrollPanel | null>;
    viewKey: string;
    eventById: ReadonlyMap<string, TimelineEventData>;
    threadRootId?: string;
    confirmedThreadReadIds?: ReadonlySet<string>;
    isWindowFocused?: boolean;
}) {
    const frame = useRef<number | null>(null);
    const readVisible = useCallback((selectedId?: string) => {
        const node = scrollPanelRef.current?.getScrollNode();
        if (!report || !node || !isWindowFocused || node.closest("[inert], [aria-hidden='true']") || !document.hasFocus() || document.visibilityState !== "visible") return;
        report(visibleReadProgressTargets(node, {
            acceptsFullyRead: (id) => {
                if (threadRootId) return false;
                if (selectedId && selectedId !== id) return false;
                const row = eventById.get(id);
                return Boolean(row?.is_remote && !row.thread_root_event_id && row.content.type !== "Encrypted");
            },
            acceptsReadReceipt: (id) => {
                if (selectedId && selectedId !== id) return false;
                const row = eventById.get(id);
                if (!row?.is_remote || row.is_redacted || row.content.type === "Encrypted") return false;
                return threadRootId
                    ? Boolean(confirmedThreadReadIds?.has(id) && (id === threadRootId || row.thread_root_event_id === threadRootId))
                    : !row.thread_root_event_id;
            },
        }));
    }, [report, scrollPanelRef, isWindowFocused, eventById, threadRootId, confirmedThreadReadIds]);

    // A scroll event can also come from pagination, restoration or a sticky live
    // tail. Only schedule a read from input, after its native scroll takes effect.
    const schedule = () => {
        if (frame.current !== null || !isWindowFocused || !document.hasFocus() || document.visibilityState !== "visible") return;
        frame.current = window.requestAnimationFrame(() => {
            frame.current = null;
            readVisible();
        });
    };
    useLayoutEffect(() => () => {
        if (frame.current !== null) window.cancelAnimationFrame(frame.current);
        frame.current = null;
    }, [viewKey, report]);

    const interactionProps: HTMLAttributes<HTMLDivElement> | undefined = report ? {
        onPointerUpCapture: (event) => {
            if (event.button !== 0 || !(event.target instanceof Element) || event.target.closest(controls)) return;
            const row = event.target.closest<HTMLElement>("[data-timeline-remote-event-id]");
            const id = row?.dataset.timelineRemoteEventId;
            if (id && scrollPanelRef.current?.getScrollNode()?.contains(row)) readVisible(id);
        },
        onWheelCapture: (event) => {
            if (!event.ctrlKey && event.target instanceof Node && scrollPanelRef.current?.getScrollNode()?.contains(event.target)) schedule();
        },
        onKeyUpCapture: (event) => {
            if (navigationKeys.has(event.key) && event.target instanceof Element
                && event.currentTarget.contains(event.target) && !event.target.closest(controls)) schedule();
        },
    } : undefined;
    return { readVisible, interactionProps };
}
