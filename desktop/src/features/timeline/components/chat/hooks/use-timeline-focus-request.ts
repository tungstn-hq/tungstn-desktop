import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { TimelineEventData, TimelineItemData } from "@/core/types";
import type { TimelineFocusRequestView, TimelineRoomActions } from "@/features/timeline/state/timeline-store-access";
import { finishEventPlacement, useEventNavigation, useNavigationStore } from "@/features/navigation";
import { shouldIncludeEvent } from "../../messages/message-panel-rows";
import type { TimelinePanelHandle } from "../../messages/timeline-panel";

function collectVisibleEventIds(
  items: TimelineItemData[],
  showStateEvents: boolean,
  ignoredUserIds?: ReadonlySet<string>,
): Set<string> {
  const visible = new Set<string>();
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    if (
      item.type === "Event"
      && item.event.remote_event_id
      && shouldIncludeEvent(items, item.event, i, showStateEvents, ignoredUserIds)
    ) {
      visible.add(item.event.remote_event_id);
    }
  }
  return visible;
}

export function useTimelineFocusRequest({
  clearEventFocusRequest, clientId, events, windowItems, renderedItems, atLiveEnd = true, isRefreshing, openTimelineAroundEvent,
  pendingFocusRequest, revealLoadedEvent, roomId, timelinePanelRef,
  revealRevision, revealReady = true, renderRevision, showStateEvents = false, ignoredUserIds,
}: {
  clearEventFocusRequest: TimelineRoomActions["clearEventFocusRequest"];
  clientId: string;
  events: TimelineEventData[];
  windowItems?: TimelineItemData[];
  renderedItems?: TimelineItemData[];
  atLiveEnd?: boolean;
  isRefreshing: boolean;
  openTimelineAroundEvent: TimelineRoomActions["openTimelineAroundEvent"];
  pendingFocusRequest: TimelineFocusRequestView | undefined;
  revealLoadedEvent: TimelineRoomActions["revealLoadedEvent"];
  roomId: string;
  timelinePanelRef: RefObject<TimelinePanelHandle | null>;
  revealRevision?: string;
  revealReady?: boolean;
  renderRevision?: number;
  showStateEvents?: boolean;
  ignoredUserIds?: ReadonlySet<string>;
}) {
  const roomKey = `${clientId}:${roomId}`;
  const requestKey = pendingFocusRequest ? `${roomKey}:${pendingFocusRequest.nonce}` : null;
  const currentKey = useRef(requestKey);
  currentKey.current = requestKey;
  const attempt = useRef<{ key: string; status: "opening" | "opened" } | null>(null);
  const [completion, setCompletion] = useState(0);
  const [failure, setFailure] = useState<{ roomKey: string; key: string; kind: "missing" | "failed" } | null>(null);
  const activeFailure = failure?.roomKey === roomKey && (!requestKey || failure.key === requestKey) ? failure : null;

  useEffect(() => () => { currentKey.current = null; }, []);
  useEffect(() => {
    if (failure && (failure.roomKey !== roomKey || (requestKey && failure.key !== requestKey))) setFailure(null);
  }, [failure, requestKey, roomKey]);
  useEffect(() => {
    if (!pendingFocusRequest || !clientId || !requestKey || isRefreshing || !revealReady || activeFailure) return;
    const request = pendingFocusRequest;
    const navigation = useEventNavigation.getState().request;
    const revision = request.exact && navigation?.result?.displayEventId === request.eventId
      && navigation.result.view.clientId === clientId && navigation.result.view.roomId === roomId
      ? navigation.revision : undefined;
    const isCurrent = () => currentKey.current === requestKey && (revision === undefined ||
      (useNavigationStore.getState().revision === revision && useNavigationStore.getState().clientId === clientId));
    const fail = (kind: "missing" | "failed") => {
      setFailure({ roomKey, key: requestKey, kind });
      finishEventPlacement(revision, true);
    };
    if (attempt.current?.key === requestKey && attempt.current.status !== "opened") return;

    const items: TimelineItemData[] = events.map((event) => ({ type: "Event", event }));
    const visibleEventIds = collectVisibleEventIds(items, showStateEvents, ignoredUserIds);
    const index = events.findIndex((event) => event.remote_event_id === request.eventId);
    let atSavedTail = false;
    if (request.restoreLatest && atLiveEnd) {
      // Latest positions are saved from the rendered room, where a whole thread can occupy one row.
      const rows = renderedItems ?? items;
      const tail = rows.findLast((item, i) => item.type === "Event" && item.event.remote_event_id
        && shouldIncludeEvent(rows, item.event, i, showStateEvents, ignoredUserIds));
      const savedRoot = events[index]?.thread_root_event_id;
      const tailEvent = tail?.type === "Event" ? tail.event : undefined;
      const sameThread = Boolean(savedRoot && (tailEvent?.remote_event_id === savedRoot || tailEvent?.thread_root_event_id === savedRoot)
        && !rows.some(item => item.type === "Event" && item.event.remote_event_id === request.eventId));
      atSavedTail = tailEvent?.remote_event_id === request.eventId || sameThread
        || events.findLast((event) => event.remote_event_id)?.remote_event_id === request.eventId;
    }

    if (index >= 0) {
      if (!visibleEventIds.has(request.eventId) && request.exact) {
        fail("missing");
        clearEventFocusRequest(clientId, roomId, request.nonce);
        return;
      }
      const inActiveWindow = !windowItems
        || windowItems.some((item) => item.type === "Event" && item.event.remote_event_id === request.eventId);
      if (!inActiveWindow) {
        revealLoadedEvent(clientId, roomId, request.eventId);
        return;
      }

      const visibleIds = renderedItems
        ? collectVisibleEventIds(renderedItems, showStateEvents, ignoredUserIds)
        : visibleEventIds;
      let target = request.eventId;
      if (!visibleIds.has(target)) {
        if (request.exact) {
          fail("missing");
          clearEventFocusRequest(clientId, roomId, request.nonce);
          return;
        }
        const threadRootId = events[index]?.thread_root_event_id;
        if (threadRootId && visibleIds.has(threadRootId)) {
          target = threadRootId;
        } else {
          // Prefer the preceding boundary; a following row is used only when there
          // is no visible predecessor. Never jump to the new tail for a hidden anchor.
          target = events.slice(0, index).findLast((event) => Boolean(event.remote_event_id) && visibleIds.has(event.remote_event_id!))?.remote_event_id
            ?? events.slice(index + 1).find((event) => Boolean(event.remote_event_id) && visibleIds.has(event.remote_event_id!))?.remote_event_id
            ?? "";
        }
      }

      // Loaded-but-busy is not missing. Store readiness and panel commits both
      // wake this effect, including when no event-array identity changed.
      if (!revealLoadedEvent(clientId, roomId, target || request.eventId)) return;
      const frame = window.requestAnimationFrame(() => {
        if (!isCurrent()) return;
        const panel = timelinePanelRef.current;
        if (!panel) return;
        if (atSavedTail || !target) {
          panel.scrollToBottom();
        } else if (!panel.scrollToEvent(target, {
          smooth: false, verifyCenter: request.viewportOffset === undefined,
          viewportOffset: request.viewportOffset,
        })) return;
        clearEventFocusRequest(clientId, roomId, request.nonce);
        finishEventPlacement(revision);
      });
      return () => window.cancelAnimationFrame(frame);
    }

    if (attempt.current?.key === requestKey) {
      fail("missing");
      clearEventFocusRequest(clientId, roomId, request.nonce);
      return;
    }
    const operation = { key: requestKey, status: "opening" as "opening" | "opened" };
    attempt.current = operation;
    void openTimelineAroundEvent(clientId, roomId, request.eventId).then((outcome) => {
      if (!isCurrent() || attempt.current !== operation) return;
      if (outcome === "failed" || outcome === "unavailable") {
        fail(outcome === "failed" ? "failed" : "missing");
        if (outcome === "unavailable") clearEventFocusRequest(clientId, roomId, request.nonce);
      } else {
        operation.status = "opened";
        if (outcome === "cancelled") attempt.current = null;
        setCompletion((value) => value + 1);
      }
    }).catch(() => {
      if (isCurrent() && attempt.current === operation) fail("failed");
    });
    return undefined;
  }, [activeFailure, atLiveEnd, clientId, clearEventFocusRequest, completion, events, windowItems, renderedItems, ignoredUserIds, isRefreshing,
    openTimelineAroundEvent, pendingFocusRequest, renderRevision, requestKey, revealLoadedEvent,
    revealReady, revealRevision, roomId, roomKey, showStateEvents, timelinePanelRef]);

  const retry = useCallback(() => {
    attempt.current = null;
    setFailure(null);
    setCompletion((value) => value + 1);
  }, []);
  const clearUnavailable = useCallback(() => {
    setFailure(null);
    clearEventFocusRequest(clientId, roomId);
  }, [clearEventFocusRequest, clientId, roomId]);
  return { unavailable: activeFailure?.kind === "missing", failed: activeFailure?.kind === "failed", retry, clearUnavailable };
}
