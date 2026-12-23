import { useCallback, useLayoutEffect, useMemo, useRef } from "react";
import * as roomBridge from "@/core/bridge/rooms";
import type { TimelineEventData, TimelineScope, TimelineView } from "@/core/types";

export interface ReadProgressTargets {
  fullyReadEventId: string | null;
  readReceiptEventId: string | null;
}

export interface FullyReadMarkerTracker {
  isAlreadySent: (eventId: string) => boolean;
  markSent: (eventId: string) => void;
  clearFailed: (eventId: string) => void;
}

interface UseTimelineReadReceiptsArgs {
  enabled: boolean;
  publicReadReceipt: boolean;
  clientId: string;
  roomId: string;
  events: TimelineEventData[];
  scope: TimelineScope;
  generation?: number;
  fullyReadTracker?: FullyReadMarkerTracker;
}

interface ReadingVisit {
  view: TimelineView;
  generation?: number;
  marker: string | null;
  receipt: { id: string; public: boolean } | null;
}

type ReadProgress = (targets: ReadProgressTargets | null) => void;

function isEventAtOrBefore(
  events: readonly TimelineEventData[],
  candidateId: string,
  referenceId: string,
): boolean {
  if (candidateId === referenceId) return true;
  let candidateIndex = -1;
  let referenceIndex = -1;
  for (let index = 0; index < events.length; index += 1) {
    const id = events[index]?.remote_event_id;
    if (id === candidateId) candidateIndex = index;
    if (id === referenceId) referenceIndex = index;
  }
  return candidateIndex >= 0 && referenceIndex >= 0 && candidateIndex <= referenceIndex;
}

export function useTimelineReadReceipts({
  enabled,
  publicReadReceipt,
  clientId,
  roomId,
  events,
  scope,
  generation,
  fullyReadTracker,
}: UseTimelineReadReceiptsArgs): ReadProgress {
  const root = scope.kind === "thread" ? scope.root_event_id : undefined;
  const isThreadScope = scope.kind === "thread";
  const eventsRef = useRef(events);
  const trackerRef = useRef(fullyReadTracker);
  useLayoutEffect(() => {
    eventsRef.current = events;
    trackerRef.current = fullyReadTracker;
  }, [events, fullyReadTracker]);
  const visit = useMemo((): ReadingVisit => {
    const normalizedScope: TimelineScope = root === undefined ? { kind: "room" } : { kind: "thread", root_event_id: root };
    return { view: { clientId, roomId, scope: normalizedScope }, generation, marker: null, receipt: null };
  }, [clientId, roomId, root, generation]);
  const current = useRef<ReadProgress | undefined>(undefined);
  const mark = useCallback<ReadProgress>((targets) => {
    if (current.current !== mark || !enabled || !clientId || visit.generation === undefined) return;
    if (!document.hasFocus() || document.visibilityState === "hidden") return;
    const marker = targets?.fullyReadEventId;
    const tracker = trackerRef.current;
    if (
      !isThreadScope
      && marker
      && !(visit.marker && isEventAtOrBefore(eventsRef.current, marker, visit.marker))
      && !tracker?.isAlreadySent(marker)
    ) {
      visit.marker = marker;
      tracker?.markSent(marker);
      void roomBridge.sendFullyReadMarker(clientId, roomId, marker).catch(() => {
        if (visit.marker === marker) visit.marker = null;
        tracker?.clearFailed(marker);
      });
    }

    const id = targets?.readReceiptEventId;
    if (!id) return;
    if (visit.receipt?.id === id && (visit.receipt.public || !publicReadReceipt)) return;
    const request = { id, public: publicReadReceipt };
    visit.receipt = request;
    const receiptType = publicReadReceipt ? "m.read" : "m.read.private";
    void roomBridge.sendTimelineReadReceipt(visit.view, visit.generation, id, receiptType).catch(() => {
      if (visit.receipt === request) visit.receipt = null;
    });
  }, [clientId, roomId, isThreadScope, enabled, publicReadReceipt, visit]);

  // A pending frame may outlive its pane, its preference or its generation.
  useLayoutEffect(() => {
    current.current = mark;
    return () => { current.current = undefined; };
  }, [mark]);

  return mark;
}
