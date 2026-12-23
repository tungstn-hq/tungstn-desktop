import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import type { TimelineEventData } from "@/core/types";
import { workspaceGeneration } from "@/stores/workspace-generation";
import { savePosition, type ReadingPosition } from "../../state/reading-position";
import type { ScrollPanel } from "./scroll-panel";

export interface ViewportAnchor { eventId: string; viewportOffset: number }

export function readViewportAnchor(node: HTMLElement, latest = false, restored?: ViewportAnchor, threadRootId?: string): ViewportAnchor | null {
    if (restored) return { eventId: restored.eventId, viewportOffset: restored.viewportOffset };
    const viewport = node.getBoundingClientRect();
    const rows = Array.from(node.querySelectorAll<HTMLElement>("[data-timeline-remote-event-id]"))
        .filter((row) => row.dataset.timelineRemoteEventId?.startsWith("$"));
    const isVisible = (candidate: HTMLElement) => {
        const bounds = candidate.getBoundingClientRect();
        return bounds.bottom > viewport.top && bounds.top < viewport.bottom;
    };
    // The detached original can precede any slice of replies. A visible reply
    // identifies the part of the thread to reopen even after more pages arrive.
    const row = latest ? rows.at(-1) : rows.find(candidate =>
        candidate.dataset.timelineRemoteEventId !== threadRootId && isVisible(candidate)) ?? rows.find(isVisible);
    if (!row) return null;
    return { eventId: row.dataset.timelineRemoteEventId!,
        viewportOffset: latest ? 12 : row.getBoundingClientRect().top - viewport.top };
}

export function useDurableReadingPosition({ clientId, roomId, events, canFollowLatest, positionBlocked, scrollPanelRef, threadRootId }: {
    clientId: string;
    roomId: string;
    events: TimelineEventData[];
    canFollowLatest: boolean;
    positionBlocked: boolean;
    threadRootId?: string;
    scrollPanelRef: RefObject<ScrollPanel | null>;
}): () => ReadingPosition | undefined {
    const generation = workspaceGeneration();
    const capturePosition = useCallback(() => {
        if (positionBlocked || generation !== workspaceGeneration()) return;
        const panel = scrollPanelRef.current;
        const node = panel?.getScrollNode();
        if (!panel || !node) return;
        const restored = panel.getScrollState().viewportAnchor;
        if (restored?.awaitingNewer) return;
        const latest = !restored && canFollowLatest && panel.isAtBottom();
        const position = readViewportAnchor(node, latest, restored, threadRootId);
        if (!position) return;
        const last = events.findLast((event) => event.remote_event_id);
        const captured: ReadingPosition = { version: 1, ...position,
            mode: latest ? "latest" : "history", latestTimestamp: last?.timestamp ?? 0 };
        savePosition(clientId, roomId, captured, threadRootId);
        return captured;
    }, [canFollowLatest, clientId, events, generation, positionBlocked, roomId, threadRootId]);
    const captureRef = useRef(capturePosition);
    useLayoutEffect(() => { captureRef.current = capturePosition; }, [capturePosition]);
    useLayoutEffect(() => () => { captureRef.current(); }, [clientId, roomId, threadRootId]);

    useEffect(() => {
        const capture = () => captureRef.current();
        window.addEventListener("pagehide", capture);
        window.addEventListener("blur", capture);
        return () => { window.removeEventListener("pagehide", capture); window.removeEventListener("blur", capture); };
    }, []);
    return capturePosition;
}
