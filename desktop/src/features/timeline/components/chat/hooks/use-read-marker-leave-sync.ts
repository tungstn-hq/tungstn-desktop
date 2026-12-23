import { useCallback, useLayoutEffect, useMemo, useRef } from "react";
import * as roomBridge from "@/core/bridge/rooms";
import type { TimelineItemData } from "@/core/types";
import {
  advancePendingReadMarkerTarget,
  isTimelineEventAtOrBefore,
  type TimelineReadMarker,
} from "../../messages/timeline-read-marker";
import type { FullyReadMarkerTracker } from "./use-timeline-read-receipts";

interface UseReadMarkerLeaveSyncArgs {
  canRecord: boolean;
  markReadAllowed: boolean;
  clientId: string;
  roomId: string;
  items: TimelineItemData[];
  readMarker: TimelineReadMarker | null;
  showStateEvents: boolean;
}

interface LeaveSyncVisit {
  clientId: string;
  roomId: string;
  canRecord: boolean;
  markReadAllowed: boolean;
  items: TimelineItemData[];
  readMarker: TimelineReadMarker | null;
  showStateEvents: boolean;
  pendingMarker: string | null;
  sentMarker: string | null;
  sentQualifyingTarget: string | null;
}

function flushVisit(visit: LeaveSyncVisit): void {
  const target = visit.pendingMarker;
  visit.pendingMarker = null;
  if (!visit.markReadAllowed || !visit.clientId || !target) return;
  if (visit.sentMarker && isTimelineEventAtOrBefore(visit.items, target, visit.sentMarker)) return;
  visit.sentMarker = target;
  void roomBridge.sendFullyReadMarker(visit.clientId, visit.roomId, target).catch(() => {
    if (visit.sentMarker === target) visit.sentMarker = null;
    if (
      visit.markReadAllowed
      && (!visit.pendingMarker || isTimelineEventAtOrBefore(visit.items, visit.pendingMarker, target))
    ) {
      visit.pendingMarker = target;
    }
  });
}

export function useReadMarkerLeaveSync({
  canRecord,
  markReadAllowed,
  clientId,
  roomId,
  items,
  readMarker,
  showStateEvents,
}: UseReadMarkerLeaveSyncArgs) {
  const visitRef = useRef<LeaveSyncVisit | null>(null);

  // Scope flush cleanup strictly to the room/account visit so opening Settings,
  // threads, pins, or losing focus never triggers writes while still in the room.
  useLayoutEffect(() => {
    const visit: LeaveSyncVisit = {
      clientId,
      roomId,
      canRecord: false,
      markReadAllowed: false,
      items: [],
      readMarker: null,
      showStateEvents: false,
      pendingMarker: null,
      sentMarker: null,
      sentQualifyingTarget: null,
    };
    visitRef.current = visit;
    return () => {
      flushVisit(visit);
      if (visitRef.current === visit) visitRef.current = null;
    };
  }, [clientId, roomId]);

  useLayoutEffect(() => {
    const visit = visitRef.current;
    if (!visit) return;
    visit.canRecord = canRecord;
    visit.markReadAllowed = markReadAllowed;
    visit.items = items;
    visit.readMarker = readMarker;
    visit.showStateEvents = showStateEvents;
    if (!markReadAllowed) {
      visit.pendingMarker = null;
    }
  }, [canRecord, markReadAllowed, items, readMarker, showStateEvents]);

  const reportVisibleFullyRead = useCallback((eventId: string | null) => {
    const visit = visitRef.current;
    if (!visit || !visit.canRecord || !visit.markReadAllowed || !visit.readMarker || !eventId) {
      return;
    }
    if (!document.hasFocus() || document.visibilityState === "hidden") return;
    const nextPending = advancePendingReadMarkerTarget({
      items: visit.items,
      marker: visit.readMarker,
      visibleEventId: eventId,
      currentPendingEventId: visit.pendingMarker,
      showStateEvents: visit.showStateEvents,
    });
    if (
      nextPending
      && visit.sentMarker
      && isTimelineEventAtOrBefore(visit.items, nextPending, visit.sentMarker)
    ) {
      return;
    }
    visit.pendingMarker = nextPending;
  }, []);

  const flushPendingReadMarker = useCallback(() => {
    const visit = visitRef.current;
    if (!visit || visit.clientId !== clientId || visit.roomId !== roomId) return;
    flushVisit(visit);
  }, [clientId, roomId]);

  const fullyReadTracker = useMemo<FullyReadMarkerTracker>(() => ({
    isAlreadySent: (eventId: string) => {
      const visit = visitRef.current;
      if (!visit || visit.clientId !== clientId || visit.roomId !== roomId || !visit.sentMarker) {
        return false;
      }
      return isTimelineEventAtOrBefore(visit.items, eventId, visit.sentMarker);
    },
    markSent: (eventId: string) => {
      const visit = visitRef.current;
      if (!visit || visit.clientId !== clientId || visit.roomId !== roomId) return;
      if (visit.sentMarker && isTimelineEventAtOrBefore(visit.items, eventId, visit.sentMarker)) return;
      visit.sentMarker = eventId;
      visit.sentQualifyingTarget = visit.readMarker
        ? advancePendingReadMarkerTarget({
          items: visit.items,
          marker: visit.readMarker,
          visibleEventId: eventId,
          currentPendingEventId: null,
          showStateEvents: visit.showStateEvents,
        })
        : null;
      if (visit.pendingMarker && isTimelineEventAtOrBefore(visit.items, visit.pendingMarker, eventId)) {
        visit.pendingMarker = null;
      }
    },
    clearFailed: (eventId: string) => {
      const visit = visitRef.current;
      if (!visit || visit.clientId !== clientId || visit.roomId !== roomId) return;
      if (visit.sentMarker !== eventId) return;
      const retryTarget = visit.sentQualifyingTarget;
      visit.sentMarker = null;
      visit.sentQualifyingTarget = null;
      if (!visit.markReadAllowed || !retryTarget) return;
      if (
        !visit.pendingMarker
        || isTimelineEventAtOrBefore(visit.items, visit.pendingMarker, retryTarget)
      ) {
        visit.pendingMarker = retryTarget;
      }
    },
  }), [clientId, roomId]);

  return {
    onVisibleFullyReadChange: canRecord ? reportVisibleFullyRead : undefined,
    flushPendingReadMarker,
    fullyReadTracker,
  };
}
