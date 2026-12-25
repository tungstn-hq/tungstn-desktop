import { MemberPresence } from "@/core/types";
import type {
  AppEvent,
  ThreadRootChange,
  TimelineDiff,
  TimelineEventData,
  TimelineItemData,
  TimelineReadReceiptDelta,
  TimelineView,
} from "@/core/types";
import { preloadAvatar } from "@/shared/avatar-cache";

const MESSAGE_TTL_MS = 5 * 60_000;

interface TimelineEventDeps {
  threadRootChanged?: (view: TimelineView, generation: number, change: ThreadRootChange) => void;
  applyThreadDiffs?: (view: TimelineView, generation: number, diffs: TimelineDiff[]) => void;
  applyDiffs: (clientId: string, roomId: string, diffs: TimelineDiff[], generation?: number) => void;
  applyReadReceiptsUpdated?: (
    view: TimelineView,
    generation: number,
    updates: TimelineReadReceiptDelta[],
  ) => void;
  applyRoomReadMarkerUpdated?: (clientId: string, roomId: string, eventId: string) => void;
  setPresence: (userId: string, presence: MemberPresence, ttlMs: number | null) => void;
}

function diffItems(diff: TimelineDiff): TimelineEventData[] {
  const eventsFromItems = (items: TimelineItemData[]) =>
    items.flatMap((item) => (item.type === "Event" ? [item.event] : []));

  switch (diff.op) {
    case "Append":
    case "Reset":
      return eventsFromItems(diff.values);
    case "Insert":
    case "Set":
    case "PushBack":
    case "PushFront":
      return diff.value.type === "Event" ? [diff.value.event] : [];
    default:
      return [];
  }
}

export function handleTimelineEvent(event: AppEvent, deps: TimelineEventDeps): boolean {
  if (event.domain === "ThreadRootChanged") {
    const { view, generation, change } = event.payload;
    deps.threadRootChanged?.(view, generation, change);
    return true;
  }
  if (event.domain === "TimelineReadReceiptsUpdated") {
    const { view, generation, updates } = event.payload;
    deps.applyReadReceiptsUpdated?.(view, generation, updates);
    return true;
  }
  if (event.domain === "RoomReadMarkerUpdated") {
    const { client_id: clientId, room_id: roomId, event_id: eventId } = event.payload;
    deps.applyRoomReadMarkerUpdated?.(clientId, roomId, eventId);
    return true;
  }
  if (event.domain !== "TimelineUpdate") return false;

  const { client_id: clientId, room_id: roomId, scope, generation, diffs } = event.payload;
  const preloadEventAvatars = (items: TimelineEventData[]) => {
    for (const item of items) {
      if (item.sender_avatar_url) {
        preloadAvatar(item.sender_avatar_url, {
          clientId,
          size: "lg",
        });
      }
    }
  };

  const timelineEvents = diffs.flatMap(diffItems);
  preloadEventAvatars(timelineEvents);

  if (scope?.kind === "thread") {
    if (typeof generation === "number") {
      deps.applyThreadDiffs?.({ clientId, roomId, scope }, generation, diffs);
    }
    return true;
  }

  const markEventSendersOnline = (items: TimelineEventData[]) => {
    const now = Date.now();
    for (const item of items) {
      if (now - item.timestamp < MESSAGE_TTL_MS) {
        deps.setPresence(item.sender_id, MemberPresence.Online, MESSAGE_TTL_MS);
      }
    }
  };

  deps.applyDiffs(clientId, roomId, diffs, generation);
  markEventSendersOnline(timelineEvents);
  return true;
}
