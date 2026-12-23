import { useCallback, useLayoutEffect, useRef, type RefObject } from "react";
import { useClientStore } from "@/stores/client-store";
import { useRoomStore } from "@/stores/room-store";
import { getTimelineEventFocus, type TimelineOpenAction } from "@/features/timeline/state/timeline-store-access";
import type { TimelinePanelHandle } from "../../messages/timeline-panel";

export function useTimelineJumpToPresent({
  clientId, roomId, isViewingHistory, openError, openTimeline, clearUnavailable, timelinePanelRef,
}: {
  clientId: string;
  roomId: string;
  isViewingHistory: boolean;
  openError: boolean;
  openTimeline: TimelineOpenAction;
  clearUnavailable: () => void;
  timelinePanelRef: RefObject<TimelinePanelHandle | null>;
}) {
  const operation = useRef(0);
  const frame = useRef<number | null>(null);
  useLayoutEffect(() => () => {
    operation.current += 1;
    if (frame.current !== null) window.cancelAnimationFrame(frame.current);
    frame.current = null;
  }, [clientId, roomId]);

  return useCallback(() => {
    if (!clientId) return;
    const request = ++operation.current;
    if (frame.current !== null) window.cancelAnimationFrame(frame.current);
    frame.current = null;
    const isCurrentView = () => operation.current === request
      && useClientStore.getState().activeClientId === clientId
      && useRoomStore.getState().activeRoomId === roomId;
    if (!isCurrentView()) return;
    if (!isViewingHistory && !openError) {
      clearUnavailable();
      timelinePanelRef.current?.scrollToBottom();
      return;
    }

    const expectedFocus = getTimelineEventFocus(clientId, roomId);
    void openTimeline(clientId, roomId).then((outcome) => {
      if (outcome !== "opened" || !isCurrentView()
        || getTimelineEventFocus(clientId, roomId) !== expectedFocus) return;
      clearUnavailable();
      frame.current = window.requestAnimationFrame(() => {
        frame.current = null;
        // A newer navigation or event focus can arrive after the open reply,
        // before this frame commits the scroll. It must keep control of placement.
        if (!isCurrentView() || getTimelineEventFocus(clientId, roomId)) return;
        timelinePanelRef.current?.scrollToBottom();
      });
    });
  }, [clientId, clearUnavailable, isViewingHistory, openError, openTimeline, roomId, timelinePanelRef]);
}
