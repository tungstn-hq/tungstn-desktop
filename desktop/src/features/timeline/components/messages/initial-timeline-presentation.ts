import type { TimelineEventData, TimelineItemData } from "@/core/types";
import { shouldIncludeEvent } from "./message-panel-rows";

export const INITIAL_TIMELINE_LOADING_INDICATOR_DELAY_MS = 500;

export interface InitialTimelinePresentationInput {
    destinationPlacementPending: boolean;
    hasSettled: boolean;
    sourcePending: boolean;
}

export interface InitialTimelinePresentationState {
    pending: boolean;
    shouldSettle: boolean;
}

/**
 * Derives the one-shot presentation state for a specific SDK timeline view.
 * Once a view has settled, later pagination must never conceal it again.
 */
export function deriveInitialTimelinePresentation({
    destinationPlacementPending,
    hasSettled,
    sourcePending,
}: InitialTimelinePresentationInput): InitialTimelinePresentationState {
    const shouldSettle = !sourcePending && !destinationPlacementPending;
    return {
        pending: !hasSettled && !shouldSettle,
        shouldSettle,
    };
}

/**
 * Checks whether a saved `restoreLatest` target already corresponds to the
 * bottom of the currently rendered/cached timeline, matching
 * `useTimelineFocusRequest`'s `atSavedTail` resolution so warm cache hits at
 * the live tail can reveal on frame 0 without flashing bottom -> history.
 */
export function isFocusTargetAtTimelineTail({
    items,
    events,
    targetEventId,
    showStateEvents,
    ignoredUserIds,
}: {
    items: TimelineItemData[];
    events: TimelineEventData[];
    targetEventId: string;
    showStateEvents: boolean;
    ignoredUserIds?: ReadonlySet<string>;
}): boolean {
    if (events.length === 0) return false;
    const lastRemoteEvent = events.findLast((event) => Boolean(event.remote_event_id));
    if (lastRemoteEvent?.remote_event_id === targetEventId) return true;
    const tailItem = items.findLast((item, index) => (
        item.type === "Event"
        && Boolean(item.event.remote_event_id)
        && shouldIncludeEvent(items, item.event, index, showStateEvents, ignoredUserIds)
    ));
    if (!tailItem || tailItem.type !== "Event") return false;
    if (tailItem.event.remote_event_id === targetEventId) return true;
    const savedEvent = events.find((event) => event.remote_event_id === targetEventId);
    const savedRoot = savedEvent?.thread_root_event_id;
    return Boolean(
        savedRoot
        && (
            tailItem.event.remote_event_id === savedRoot
            || tailItem.event.thread_root_event_id === savedRoot
        )
        && !items.some((item) => item.type === "Event" && item.event.remote_event_id === targetEventId),
    );
}
