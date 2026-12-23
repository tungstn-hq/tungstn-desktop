import { eventItems } from "@/features/timeline/model/timeline-normalize";
import {
  localMessageMatchesTransaction,
  removeLocalMessage,
} from "./timeline-local-message-state";
import {
  type PendingLocalMessagesByRoom,
  removePendingLocalMessage,
} from "./timeline-pending-local-messages";
import { buildTimelineWindow, type RoomTimeline } from "./timeline-room-state";
import { setRoomIndex, setRoomItemIndex } from "./timeline-store-items";
import { removeTimelineWindowItems } from "./timeline-window-controller";

interface LocalMessageCleanupState {
  timelines: Record<string, RoomTimeline>;
  pendingLocalMessages: PendingLocalMessagesByRoom;
}

export function removeLocalMessageFromState(
  state: LocalMessageCleanupState,
  timelineKey: string,
  transactionId: string,
): LocalMessageCleanupState {
  const pendingLocalMessages = removePendingLocalMessage(
    state.pendingLocalMessages,
    timelineKey,
    transactionId,
  );
  const current = state.timelines[timelineKey];
  if (!current) {
    return pendingLocalMessages === state.pendingLocalMessages
      ? state
      : { ...state, pendingLocalMessages };
  }

  const items = removeLocalMessage(current.items, transactionId);
  const sourceItems = current.sourceItems
    ? removeLocalMessage(current.sourceItems, transactionId)
    : undefined;
  if (items !== current.items) {
    const events = eventItems(items);
    const window = buildTimelineWindow(items, current.hitStart, current.hitEnd);
    setRoomItemIndex(timelineKey, items);
    setRoomIndex(timelineKey, events);
    return {
      pendingLocalMessages,
      timelines: {
        ...state.timelines,
        [timelineKey]: { ...current, sourceItems, items, events, window },
      },
    };
  }

  const window = removeTimelineWindowItems(current.window, (item) => (
    item.type === "Event" && localMessageMatchesTransaction(item.event, transactionId)
  ));
  const sourceItemsChanged = current.sourceItems !== undefined
    && sourceItems !== current.sourceItems;
  if (
    pendingLocalMessages === state.pendingLocalMessages
    && window === current.window
    && !sourceItemsChanged
  ) {
    return state;
  }

  return {
    pendingLocalMessages,
    timelines: {
      ...state.timelines,
      [timelineKey]: { ...current, sourceItems, window },
    },
  };
}
