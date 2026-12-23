import { useEffect } from "react";
import { subscribeToOnlineStatus } from "@/lib/online-status";

export function useTimelineLocalMessageTimeouts(syncLocalMessageTimeouts: () => void): void {
    useEffect(() => {
        syncLocalMessageTimeouts();
        if (typeof window === "undefined" || typeof document === "undefined") return undefined;

        const syncWhenVisible = () => {
            if (document.visibilityState === "hidden") return;
            syncLocalMessageTimeouts();
        };

        window.addEventListener("focus", syncWhenVisible);
        document.addEventListener("visibilitychange", syncWhenVisible);
        const unsubscribeOnlineStatus = subscribeToOnlineStatus(syncLocalMessageTimeouts);
        return () => {
            window.removeEventListener("focus", syncWhenVisible);
            document.removeEventListener("visibilitychange", syncWhenVisible);
            unsubscribeOnlineStatus();
        };
    }, [syncLocalMessageTimeouts]);
}
