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
