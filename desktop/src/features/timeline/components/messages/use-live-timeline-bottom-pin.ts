import { useLayoutEffect, useRef, useState } from "react";
import { LiveTimelineBottomPin } from "./live-timeline-bottom-pin";

interface LiveTimelineBottomPinOptions {
    placementBlocked: boolean;
    isLiveTimeline: boolean;
    presentationGeneration: number;
    pinBottomSync: () => void;
    followUpPinBottom: () => void;
    viewKey: string;
}

/**
 * Applies synchronous frame-1 bottom placement before initial reveal, then keeps
 * a non-blocking post-paint follow-up frame alive until superseded or unmounted.
 */
export function useLiveTimelineBottomPin({
    placementBlocked,
    isLiveTimeline,
    presentationGeneration,
    pinBottomSync,
    followUpPinBottom,
    viewKey,
}: LiveTimelineBottomPinOptions): boolean {
    const [bottomPin] = useState(() => new LiveTimelineBottomPin());
    const [completedKey, setCompletedKey] = useState<string | null>(null);
    const completedKeyRef = useRef<string | null>(null);
    const pinBottomSyncRef = useRef(pinBottomSync);
    const followUpPinBottomRef = useRef(followUpPinBottom);
    pinBottomSyncRef.current = pinBottomSync;
    followUpPinBottomRef.current = followUpPinBottom;
    const placementKey = `${presentationGeneration}:${viewKey}`;

    useLayoutEffect(() => {
        if (!isLiveTimeline || placementBlocked) return;
        if (completedKeyRef.current === placementKey) return;
        completedKeyRef.current = placementKey;
        bottomPin.place(
            () => pinBottomSyncRef.current(),
            () => setCompletedKey(placementKey),
            () => followUpPinBottomRef.current(),
        );
    }, [bottomPin, isLiveTimeline, placementBlocked, placementKey]);

    useLayoutEffect(() => () => bottomPin.cancel(), [bottomPin, isLiveTimeline, placementKey]);

    return isLiveTimeline && completedKey !== placementKey;
}
