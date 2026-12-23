import { timelineRoomKey, useTimelineStore } from "@/features/timeline/state/timeline-store";
import { useEffect, useMemo, useState } from "react";
import type { TimelineRoomActions } from "@/features/timeline/state/timeline-store-access";

interface UseTimelineLifecycleArgs {
  clientId: string;
  roomId: string;
  enabled?: boolean;
  openTimeline: TimelineRoomActions["openTimeline"];
  closeTimeline: TimelineRoomActions["closeTimeline"];
}

export function useTimelineLifecycle({
  clientId,
  roomId,
  enabled = true,
  openTimeline,
  closeTimeline,
}: UseTimelineLifecycleArgs) {
  const sourceReady = useTimelineStore((state) => {
    const timeline = state.timelines[timelineRoomKey(clientId, roomId)];
    return timeline?.lifecycle === "ready" && !timeline.openError;
  });
  const session = useMemo(() => ({ clientId, roomId, enabled, openTimeline, closeTimeline }),
    [clientId, roomId, enabled, openTimeline, closeTimeline]);
  const [openedSession, setOpenedSession] = useState<{ session: typeof session; failed: boolean } | null>(null);

  useEffect(() => {
    const { clientId, roomId, enabled, openTimeline, closeTimeline } = session;
    if (!clientId || !enabled) return;
    let active = true;
    void openTimeline(clientId, roomId).then((outcome) => {
      if (active && outcome !== "cancelled") setOpenedSession({ session, failed: outcome === "failed" });
    }).catch(() => undefined);
    return () => {
      active = false;
      void closeTimeline(clientId, roomId);
    };
  }, [session]);

  // Cached state can still say "ready" in the render that starts this open.
  // Restoration must wait for this mount's fresh snapshot, even on a cache hit.
  return enabled && openedSession?.session === session && (!openedSession.failed || sourceReady);
}
