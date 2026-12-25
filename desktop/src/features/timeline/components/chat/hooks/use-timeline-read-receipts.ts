import { useCallback, useLayoutEffect, useMemo, useRef } from "react";
import * as roomBridge from "@/core/bridge/rooms";
import type { TimelineEventData, TimelineScope, TimelineView } from "@/core/types";

export interface ReadProgressTargets {
  fullyReadEventId: string | null;
  readReceiptEventId: string | null;
}

export interface FullyReadMarkerTracker {
  isAlreadySent: (eventId: string) => boolean;
  wasLocallySent: (eventId: string) => boolean;
  markSent: (eventId: string) => void;
  clearFailed: (eventId: string) => void;
  clearPending: () => void;
}

interface UseTimelineReadReceiptsArgs {
  enabled: boolean;
  isWindowFocused?: boolean;
  publicReadReceipt: boolean;
  clientId: string;
  roomId: string;
  events?: TimelineEventData[];
  scope: TimelineScope;
  generation?: number;
  fullyReadTracker?: FullyReadMarkerTracker;
}

interface ReadingVisit {
  view: TimelineView;
  generation?: number;
  receipt: { id: string; public: boolean } | null;
}

type ReadProgress = (targets: ReadProgressTargets | null) => Promise<boolean>;

/**
 * Dispatches scoped `m.read` / `m.read.private` read receipts for main-timeline
 * and thread views. Automatic `m.fully_read` advancement is owned exclusively
 * by `useReadMarkerLeaveSync` so per-wheel/click interactions never emit noisy
 * or premature `/read_markers` writes.
 */
export function useTimelineReadReceipts({
  enabled,
  isWindowFocused = true,
  publicReadReceipt,
  clientId,
  roomId,
  scope,
  generation,
}: UseTimelineReadReceiptsArgs): ReadProgress {
  const root = scope.kind === "thread" ? scope.root_event_id : undefined;
  const visit = useMemo((): ReadingVisit => {
    const normalizedScope: TimelineScope = root === undefined ? { kind: "room" } : { kind: "thread", root_event_id: root };
    return { view: { clientId, roomId, scope: normalizedScope }, generation, receipt: null };
  }, [clientId, roomId, root, generation]);
  const current = useRef<ReadProgress | undefined>(undefined);
  const mark = useCallback<ReadProgress>((targets) => {
    if (current.current !== mark || !enabled || !isWindowFocused || !clientId || visit.generation === undefined) {
      return Promise.resolve(false);
    }
    if (!document.hasFocus() || document.visibilityState !== "visible") {
      return Promise.resolve(false);
    }

    const id = targets?.readReceiptEventId;
    if (!id) return Promise.resolve(true);
    if (visit.receipt?.id === id && (visit.receipt.public || !publicReadReceipt)) {
      return Promise.resolve(true);
    }
    const request = { id, public: publicReadReceipt };
    visit.receipt = request;
    const receiptType = publicReadReceipt ? "m.read" : "m.read.private";
    return roomBridge.sendTimelineReadReceipt(visit.view, visit.generation, id, receiptType).then(
      () => true,
      () => {
        if (visit.receipt === request) visit.receipt = null;
        return false;
      },
    );
  }, [clientId, enabled, isWindowFocused, publicReadReceipt, visit]);

  // A pending frame may outlive its pane, its preference or its generation.
  useLayoutEffect(() => {
    current.current = mark;
    return () => { current.current = undefined; };
  }, [mark]);

  return mark;
}
