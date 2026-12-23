import { useLayoutEffect, useState } from "react";
import { LiveTimelineBottomPin } from "./live-timeline-bottom-pin";

interface LiveTimelineBottomPinOptions {
    placementBlocked: boolean;
    isLiveTimeline: boolean;
    presentationGeneration: number;
    scrollToBottom: () => void;
    viewKey: string;
}

/** Applies DOM placement only after the SDK-selected timeline has committed. */
export function useLiveTimelineBottomPin({
    placementBlocked,
    isLiveTimeline,
    presentationGeneration,
    scrollToBottom,
    viewKey,
}: LiveTimelineBottomPinOptions): boolean {
    const [bottomPin] = useState(() => new LiveTimelineBottomPin());
    const [completedKey, setCompletedKey] = useState<string | null>(null);
    const placementKey = `${presentationGeneration}:${viewKey}`;

    useLayoutEffect(() => {
        if (!isLiveTimeline || placementBlocked || completedKey === placementKey) return;
        bottomPin.place(scrollToBottom, () => setCompletedKey(placementKey));
        return () => bottomPin.cancel();
    }, [bottomPin, completedKey, isLiveTimeline, placementBlocked, placementKey, scrollToBottom]);

    return isLiveTimeline && completedKey !== placementKey;
}
