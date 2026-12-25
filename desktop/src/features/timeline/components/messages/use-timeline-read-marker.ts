import { useCallback, useMemo, useState } from "react";
import type { TimelineItemData } from "@/core/types";
import {
    buildReadMarkerAfterEvent,
    findTimelineReadMarker,
    readMarkerPrecedesExistingEvents,
    timelineHasEventId,
    type TimelineReadMarker,
} from "./timeline-read-marker";

interface TimelineReadMarkerOptions {
    clientId: string;
    roomId: string;
    items: TimelineItemData[];
    ready: boolean;
    isWindowFocused: boolean;
    fullyReadEventId?: string | null;
    isLocalFullyRead?: (eventId: string) => boolean;
    ownUserId?: string | null;
    showStateEvents?: boolean;
    ignoredUserIds?: ReadonlySet<string>;
}

interface ReadMarkerVisit {
    scope: object;
    items: TimelineItemData[] | null;
    sourceMarker: TimelineReadMarker | null;
    marker: TimelineReadMarker | null;
    dismissed: boolean;
    lastFullyReadEventId: string | null;
    initializedFullyRead: boolean;
}

function createVisit(scope: object): ReadMarkerVisit {
    return {
        scope,
        items: null,
        sourceMarker: null,
        marker: null,
        dismissed: false,
        lastFullyReadEventId: null,
        initializedFullyRead: false,
    };
}

export function useTimelineReadMarker({
    clientId,
    roomId,
    items,
    ready,
    isWindowFocused,
    fullyReadEventId = null,
    isLocalFullyRead,
    ownUserId = null,
    showStateEvents = true,
    ignoredUserIds,
}: TimelineReadMarkerOptions) {
    // A new identity on every room/account switch also protects a later visit
    // to the same room from a send that finishes after navigation.
    const scope = useMemo(() => ({ clientId, roomId }), [clientId, roomId]);
    const [storedVisit, setVisit] = useState(() => createVisit(scope));
    let visit = storedVisit.scope === scope ? storedVisit : createVisit(scope);

    // Capture before committing children, so receipt updates cannot move the
    // boundary first. Wait for the fresh open snapshot, not cached room items.
    if (ready) {
        let nextVisit = visit;

        if (nextVisit.items !== items) {
            const sourceMarker = findTimelineReadMarker(items);
            let marker = nextVisit.marker;
            const changedBoundary = sourceMarker?.nextEventId !== nextVisit.sourceMarker?.nextEventId;
            if (!marker && sourceMarker && changedBoundary) {
                const historical = !nextVisit.items || readMarkerPrecedesExistingEvents(sourceMarker, items, nextVisit.items);
                if (!isWindowFocused || (!nextVisit.dismissed && historical)) marker = sourceMarker;
            }
            nextVisit = { ...nextVisit, items, sourceMarker, marker };
        }

        if (!nextVisit.initializedFullyRead) {
            nextVisit = {
                ...nextVisit,
                initializedFullyRead: true,
                lastFullyReadEventId: fullyReadEventId,
            };
        } else if (fullyReadEventId !== nextVisit.lastFullyReadEventId) {
            // Only external multi-device m.fully_read sync updates reconcile the
            // visual NEW divider during an active visit. Local sends stay pinned.
            if (fullyReadEventId && !isLocalFullyRead?.(fullyReadEventId)) {
                const syncedMarker = timelineHasEventId(items, fullyReadEventId)
                    ? buildReadMarkerAfterEvent(items, fullyReadEventId, {
                        ownUserId,
                        showStateEvents,
                        ignoredUserIds,
                    })
                    : null;
                nextVisit = {
                    ...nextVisit,
                    marker: syncedMarker,
                    dismissed: syncedMarker === null ? nextVisit.dismissed : false,
                    lastFullyReadEventId: fullyReadEventId,
                };
            } else {
                nextVisit = {
                    ...nextVisit,
                    lastFullyReadEventId: fullyReadEventId,
                };
            }
        }

        visit = nextVisit;
    }
    if (visit !== storedVisit) setVisit(visit);

    const dismissReadMarker = useCallback(() => {
        setVisit((current) => current.scope === scope
            ? { ...current, marker: null, dismissed: true }
            : current);
    }, [scope]);

    return { readMarker: visit.marker, dismissReadMarker };
}
