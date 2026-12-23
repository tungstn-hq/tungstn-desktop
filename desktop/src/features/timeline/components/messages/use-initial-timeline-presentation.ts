import { useLayoutEffect, useMemo, useState } from "react";
import { deriveInitialTimelinePresentation } from "./initial-timeline-presentation";

interface InitialTimelinePresentationOptions {
    destinationPlacementPending: boolean;
    sourcePending: boolean;
    presentationGeneration: number;
    viewKey: string;
}

export function useInitialTimelinePresentation({
    destinationPlacementPending,
    sourcePending,
    presentationGeneration,
    viewKey,
}: InitialTimelinePresentationOptions): boolean {
    const presentationKey = useMemo(
        () => `${presentationGeneration}:${viewKey}`,
        [presentationGeneration, viewKey],
    );
    const [settledPresentationKey, setSettledPresentationKey] = useState<string | null>(null);
    const presentation = deriveInitialTimelinePresentation({
        destinationPlacementPending,
        hasSettled: settledPresentationKey === presentationKey,
        sourcePending,
    });

    useLayoutEffect(() => {
        if (!presentation.shouldSettle || settledPresentationKey === presentationKey) return;
        setSettledPresentationKey(presentationKey);
    }, [presentation.shouldSettle, presentationKey, settledPresentationKey]);

    return presentation.pending;
}
