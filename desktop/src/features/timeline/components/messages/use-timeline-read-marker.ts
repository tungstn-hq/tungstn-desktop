import { useCallback, useMemo, useState } from "react";
import type { TimelineItemData } from "@/core/types";
import {
    findTimelineReadMarker,
    readMarkerPrecedesExistingEvents,
    type TimelineReadMarker,
} from "./timeline-read-marker";

interface TimelineReadMarkerOptions {
    clientId: string;
    roomId: string;
    items: TimelineItemData[];
    ready: boolean;
    isWindowFocused: boolean;
}

interface ReadMarkerVisit {
    scope: object;
    items: TimelineItemData[] | null;
    sourceMarker: TimelineReadMarker | null;
    marker: TimelineReadMarker | null;
    dismissed: boolean;
}

function createVisit(scope: object): ReadMarkerVisit {
    return { scope, items: null, sourceMarker: null, marker: null, dismissed: false };
}

export function useTimelineReadMarker({ clientId, roomId, items, ready, isWindowFocused }: TimelineReadMarkerOptions) {
    // A new identity on every room/account switch also protects a later visit
    // to the same room from a send that finishes after navigation.
    const scope = useMemo(() => ({ clientId, roomId }), [clientId, roomId]);
    const [storedVisit, setVisit] = useState(() => createVisit(scope));
    let visit = storedVisit.scope === scope ? storedVisit : createVisit(scope);

    // Capture before committing children, so receipt updates cannot move the
    // boundary first. Wait for the fresh open snapshot, not cached room items.
    if (ready && visit.items !== items) {
        const sourceMarker = findTimelineReadMarker(items);
        let marker = visit.marker;
        const changedBoundary = sourceMarker?.nextEventId !== visit.sourceMarker?.nextEventId;
        if (!marker && sourceMarker && changedBoundary) {
            const historical = !visit.items || readMarkerPrecedesExistingEvents(sourceMarker, items, visit.items);
            if (!isWindowFocused || (!visit.dismissed && historical)) marker = sourceMarker;
        }
        visit = { ...visit, items, sourceMarker, marker };
    }
    if (visit !== storedVisit) setVisit(visit);

    const dismissReadMarker = useCallback(() => {
        setVisit((current) => current.scope === scope
            ? { ...current, marker: null, dismissed: true }
            : current);
    }, [scope]);

    return { readMarker: visit.marker, dismissReadMarker };
}
