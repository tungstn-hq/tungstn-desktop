import { useMemo } from "react";
import type { TimelineEventData } from "@/core/types";
import { timelineEventLookupIds } from "@/features/timeline/model/timeline-event-ids";

export function useTimelineEventMap(
  events: TimelineEventData[],
) {
  return useMemo(() => {
    const map = new Map<string, TimelineEventData>();
    for (const event of events) {
      for (const id of timelineEventLookupIds(event)) {
        map.set(id, event);
      }
    }
    return map;
  }, [events]);
}
