import type { TimelineEventData, TimelineItemData } from "@/core/types";

export interface TimelineReadMarker {
    item: Extract<TimelineItemData, { type: "ReadMarker" }>;
    previousEventId: string | null;
    nextEventId: string;
}

function eventId(event: TimelineEventData): string {
    return event.remote_event_id ?? event.event_or_transaction_id;
}

function findReadMarkerBoundaryIndex(
    items: readonly TimelineItemData[],
    marker: TimelineReadMarker,
): number {
    let insertionIndex = items.findIndex((item) => item.type === "Event" && eventId(item.event) === marker.nextEventId);
    if (insertionIndex < 0 && marker.previousEventId) {
        const previousIndex = items.findIndex((item) => item.type === "Event" && eventId(item.event) === marker.previousEventId);
        if (previousIndex >= 0) {
            insertionIndex = items.findIndex((item, index) => index > previousIndex && item.type === "Event");
        }
    }
    return insertionIndex;
}

export function isTimelineEventAtOrBefore(
    items: readonly TimelineItemData[],
    candidateId: string,
    referenceId: string,
): boolean {
    if (candidateId === referenceId) return true;
    let candidateIndex = -1;
    let referenceIndex = -1;
    for (let index = 0; index < items.length; index += 1) {
        const item = items[index];
        if (item?.type !== "Event") continue;
        const id = eventId(item.event);
        if (id === candidateId) candidateIndex = index;
        if (id === referenceId) referenceIndex = index;
    }
    return candidateIndex >= 0 && referenceIndex >= 0 && candidateIndex <= referenceIndex;
}

export function timelineHasEventId(
    items: readonly TimelineItemData[],
    targetEventId: string,
): boolean {
    for (const item of items) {
        if (item.type !== "Event") continue;
        if (
            item.event.remote_event_id === targetEventId
            || item.event.event_or_transaction_id === targetEventId
        ) {
            return true;
        }
    }
    return false;
}

export interface BuildReadMarkerOptions {
    ownUserId?: string | null;
    showStateEvents?: boolean;
    ignoredUserIds?: ReadonlySet<string>;
}

export function buildReadMarkerAfterEvent(
    items: readonly TimelineItemData[],
    fullyReadEventId: string,
    options: BuildReadMarkerOptions = {},
): TimelineReadMarker | null {
    const eventIndex = items.findIndex((item) => (
        item.type === "Event"
        && (
            item.event.remote_event_id === fullyReadEventId
            || item.event.event_or_transaction_id === fullyReadEventId
        )
    ));
    if (eventIndex < 0) return null;
    for (let index = eventIndex + 1; index < items.length; index += 1) {
        const nextItem = items[index];
        if (nextItem?.type !== "Event") continue;
        const { event } = nextItem;
        if (!event.is_remote) continue;
        if (options.ownUserId && event.sender_id === options.ownUserId) continue;
        if (event.content.type === "State" && options.showStateEvents === false) continue;
        if (event.content.type !== "State" && options.ignoredUserIds?.has(event.sender_id)) continue;
        return {
            item: {
                type: "ReadMarker",
                timeline_item_id: `sync-read-marker:${fullyReadEventId}`,
            },
            previousEventId: fullyReadEventId,
            nextEventId: eventId(event),
        };
    }
    return null;
}

export function advancePendingReadMarkerTarget({
    items,
    marker,
    fullyReadEventId = null,
    visibleEventId,
    currentPendingEventId,
    showStateEvents = true,
}: {
    items: readonly TimelineItemData[];
    marker: TimelineReadMarker | null;
    fullyReadEventId?: string | null;
    visibleEventId: string | null;
    currentPendingEventId: string | null;
    showStateEvents?: boolean;
}): string | null {
    if (!visibleEventId) return currentPendingEventId;

    let candidateIndex = -1;
    for (let index = 0; index < items.length; index += 1) {
        const item = items[index];
        if (item?.type !== "Event") continue;
        if (
            item.event.is_remote
            && !item.event.thread_root_event_id
            && item.event.content.type !== "Encrypted"
            && item.event.remote_event_id === visibleEventId
        ) {
            candidateIndex = index;
            break;
        }
    }
    if (candidateIndex < 0) return currentPendingEventId;

    if (marker) {
        const boundaryIndex = findReadMarkerBoundaryIndex(items, marker);
        if (boundaryIndex < 0 || candidateIndex < boundaryIndex) return currentPendingEventId;
    } else if (fullyReadEventId) {
        const fullyReadIndex = items.findIndex((item) => (
            item.type === "Event"
            && (
                item.event.remote_event_id === fullyReadEventId
                || item.event.event_or_transaction_id === fullyReadEventId
            )
        ));
        // Protect an unreached off-window m.fully_read bookmark from being
        // silently overwritten on passive viewport measurement or room leave.
        if (fullyReadIndex < 0) return currentPendingEventId;
        if (candidateIndex <= fullyReadIndex) return currentPendingEventId;
    }

    let effectiveIndex = candidateIndex;
    if (!showStateEvents) {
        // When the reader reaches the last visible event at the live tail and only
        // hidden main-timeline State events follow it, advance past them too so
        // enabling Developer Mode later does not resurrect a stale NEW divider.
        let trailingHiddenStateIndex = -1;
        let onlyHiddenStateFollows = true;
        for (let index = candidateIndex + 1; index < items.length; index += 1) {
            const item = items[index];
            if (!item || item.type !== "Event") continue;
            const { event } = item;
            if (event.content.type === "State" && !event.thread_root_event_id) {
                if (event.is_remote && event.remote_event_id) {
                    trailingHiddenStateIndex = index;
                }
                continue;
            }
            onlyHiddenStateFollows = false;
            break;
        }
        if (onlyHiddenStateFollows && trailingHiddenStateIndex >= 0) {
            effectiveIndex = trailingHiddenStateIndex;
        }
    }

    const effectiveItem = items[effectiveIndex];
    if (effectiveItem?.type !== "Event" || !effectiveItem.event.remote_event_id) {
        return currentPendingEventId;
    }
    const nextEventId = effectiveItem.event.remote_event_id;
    if (currentPendingEventId && isTimelineEventAtOrBefore(items, nextEventId, currentPendingEventId)) {
        return currentPendingEventId;
    }
    return nextEventId;
}

export function findTimelineReadMarker(items: TimelineItemData[]): TimelineReadMarker | null {
    let previousEventId: string | null = null;
    let marker: TimelineReadMarker["item"] | null = null;
    for (const item of items) {
        if (item.type === "ReadMarker") marker = item;
        if (item.type !== "Event") continue;
        if (marker) return { item: marker, previousEventId, nextEventId: eventId(item.event) };
        previousEventId = eventId(item.event);
    }
    return null;
}

// A marker revealed by pagination belongs to existing history. Appended live
// messages in a focused window should not start a new unread divider.
export function readMarkerPrecedesExistingEvents(
    marker: TimelineReadMarker,
    items: TimelineItemData[],
    previousItems: TimelineItemData[],
): boolean {
    const previousIds = new Set(previousItems.flatMap((item) => item.type === "Event" ? [eventId(item.event)] : []));
    let afterMarker = false;
    for (const item of items) {
        if (item.type !== "Event") continue;
        const id = eventId(item.event);
        if (id === marker.nextEventId) afterMarker = true;
        if (afterMarker && previousIds.has(id)) return true;
    }
    return false;
}

// The SDK marker tracks live read progress; the visual divider stays anchored
// to the events at the unread boundary for this room visit.
export function projectTimelineReadMarker(
    items: TimelineItemData[],
    marker: TimelineReadMarker | null,
): TimelineItemData[] {
    const result: TimelineItemData[] = items.filter((item) => item.type !== "ReadMarker");
    if (!marker) return result;
    const insertionIndex = findReadMarkerBoundaryIndex(result, marker);
    if (insertionIndex >= 0) result.splice(insertionIndex, 0, marker.item);
    return result;
}
