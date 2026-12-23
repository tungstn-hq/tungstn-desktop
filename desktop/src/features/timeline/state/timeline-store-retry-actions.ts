import { eventItems } from "@/features/timeline/model/timeline-normalize";
import { timelineHasRemoteReplacementForLocalEcho } from "@/features/timeline/model/timeline-local-echo-identity";
import { getOnlineStatus } from "@/lib/online-status";
import { useRoomStore } from "@/stores/room-store";
import {
  isDiscardableLocalMessage,
  isOutstandingLocalMessage,
  localMessageMatchesTransaction,
  markLocalMessageRetryFailed,
  markLocalMessageRetrySending,
} from "./timeline-local-message-state";
import {
  localMessageEventFromTimeline,
  localMessageIsVisible,
  isPendingLocalMessage,
  type PendingLocalMessagesByRoom,
  updatePendingLocalMessage,
} from "./timeline-pending-local-messages";
import {
  buildTimelineWindow,
  type RoomTimeline,
} from "./timeline-room-state";
import {
  setRoomIndex,
  setRoomItemIndex,
} from "./timeline-store-items";
import { removeLocalMessageFromState } from "./timeline-store-local-message-cleanup";
import { removeTimelineWindowItems } from "./timeline-window-controller";

export const LOCAL_MESSAGE_RETRY_TIMEOUT_MS = 60 * 1_000;
export const LOCAL_MESSAGE_RETRY_TIMEOUT_MESSAGE = "Message send timed out";

interface TimelineRetryState {
  timelines: Record<string, RoomTimeline>;
  pendingLocalMessages: PendingLocalMessagesByRoom;
}

type TimelineRetrySet = (
  updater: (state: TimelineRetryState) => TimelineRetryState,
) => void;

interface TimelineRetryActionsOptions {
  timelineRoomKey: (clientId: string, roomId: string) => string;
  getTimeline: (timelineKey: string) => RoomTimeline | undefined;
  getTimelines: () => Record<string, RoomTimeline>;
  getPendingLocalMessages: () => PendingLocalMessagesByRoom;
  setTimelineState: TimelineRetrySet;
  retryLocalMessage: (clientId: string, roomId: string, transactionId: string) => Promise<void>;
  discardLocalMessage: (clientId: string, roomId: string, transactionId: string) => Promise<void>;
  getOnlineStatus?: () => boolean;
}

export function createTimelineRetryActions(options: TimelineRetryActionsOptions) {
  const retryTimeouts = new Map<string, ReturnType<typeof setTimeout>>();

  const retryTimeoutKey = (timelineKey: string, transactionId: string): string => (
    `${timelineKey}\0${transactionId}`
  );

  const isOnline = (): boolean => {
    try {
      return (options.getOnlineStatus ?? getOnlineStatus)();
    } catch {
      return true;
    }
  };

  const clearRetryTimeout = (timelineKey: string, transactionId: string): void => {
    const key = retryTimeoutKey(timelineKey, transactionId);
    const timer = retryTimeouts.get(key);
    if (!timer) return;
    clearTimeout(timer);
    retryTimeouts.delete(key);
  };

  const markRetryTimedOut = (timelineKey: string, transactionId: string): void => {
    clearRetryTimeout(timelineKey, transactionId);
    options.setTimelineState((state) => {
      const current = state.timelines[timelineKey];
      const target = localMessageEventFromTimeline(current?.items ?? [], transactionId)
        ?? state.pendingLocalMessages[timelineKey]?.[transactionId];
      if (target?.local_send_state !== "Sending" || target.status !== "Sending") return state;

      const pendingLocalMessages = updatePendingLocalMessage(
        state.pendingLocalMessages,
        timelineKey,
        transactionId,
        (event) => ({
          ...event,
          status: { Error: { message: LOCAL_MESSAGE_RETRY_TIMEOUT_MESSAGE } },
          local_send_state: { Error: { message: LOCAL_MESSAGE_RETRY_TIMEOUT_MESSAGE } },
        }),
      );

      if (!current || !localMessageIsVisible(current.items, transactionId)) {
        return { pendingLocalMessages, timelines: state.timelines };
      }

      const items = markLocalMessageRetryFailed(
        current.items,
        transactionId,
        LOCAL_MESSAGE_RETRY_TIMEOUT_MESSAGE,
      );
      const sourceItems = current.sourceItems
        ? markLocalMessageRetryFailed(current.sourceItems, transactionId, LOCAL_MESSAGE_RETRY_TIMEOUT_MESSAGE)
        : undefined;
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
    });
  };

  const scheduleRetryTimeout = (
    timelineKey: string,
    transactionId: string,
    delayMs = LOCAL_MESSAGE_RETRY_TIMEOUT_MS,
  ): void => {
    clearRetryTimeout(timelineKey, transactionId);
    if (!isOnline() || delayMs <= 0) {
      markRetryTimedOut(timelineKey, transactionId);
      return;
    }
    retryTimeouts.set(
      retryTimeoutKey(timelineKey, transactionId),
      setTimeout(() => markRetryTimedOut(timelineKey, transactionId), delayMs),
    );
  };

  const clearRoomRetryTimers = (timelineKey: string): void => {
    const prefix = `${timelineKey}\0`;
    for (const [key, timer] of retryTimeouts) {
      if (!key.startsWith(prefix)) continue;
      clearTimeout(timer);
      retryTimeouts.delete(key);
    }
  };

  const clearAllRetryTimers = (): void => {
    for (const timer of retryTimeouts.values()) clearTimeout(timer);
    retryTimeouts.clear();
  };

  const syncLocalMessageTimeoutsForOpenTimelines = (): void => {
    const activeTimeoutKeys = new Set<string>();
    const pendingLocalMessages = options.getPendingLocalMessages();
    const timelineKeys = new Set([
      ...Object.keys(options.getTimelines()),
      ...Object.keys(pendingLocalMessages),
    ]);
    for (const timelineKey of timelineKeys) {
      const timelineEvents = options.getTimelines()[timelineKey]?.events ?? [];
      const eventsByTransaction = new Map<string, typeof timelineEvents[number]>();
      for (const event of Object.values(pendingLocalMessages[timelineKey] ?? {})) {
        if (event.transaction_id) eventsByTransaction.set(event.transaction_id, event);
      }
      for (const event of timelineEvents) {
        if (event.transaction_id && isPendingLocalMessage(event)) {
          eventsByTransaction.set(event.transaction_id, event);
        }
      }
      const events = Array.from(eventsByTransaction.values());
      for (const event of events) {
        const transactionId = event.transaction_id;
        if (!transactionId) continue;
        const timeoutKey = retryTimeoutKey(timelineKey, transactionId);
        if (event.local_send_state !== "Sending" || event.status !== "Sending") {
          clearRetryTimeout(timelineKey, transactionId);
          continue;
        }

        activeTimeoutKeys.add(timeoutKey);
        const currentlyOnline = isOnline();
        if (retryTimeouts.has(timeoutKey) && currentlyOnline) continue;

        const remainingMs = currentlyOnline
          ? Math.max(
            0,
            LOCAL_MESSAGE_RETRY_TIMEOUT_MS - Math.max(0, Date.now() - event.timestamp),
          )
          : 0;
        if (remainingMs === 0) {
          markRetryTimedOut(timelineKey, transactionId);
        } else {
          scheduleRetryTimeout(timelineKey, transactionId, remainingMs);
        }
      }
    }

    for (const [timeoutKey, timer] of retryTimeouts) {
      if (activeTimeoutKeys.has(timeoutKey)) continue;
      clearTimeout(timer);
      retryTimeouts.delete(timeoutKey);
    }
  };

  const retryLocalMessage = async (
    clientId: string,
    roomId: string,
    transactionId: string,
  ): Promise<boolean> => {
    const key = options.timelineRoomKey(clientId, roomId);
    const timeline = options.getTimeline(key);
    if (!timeline) return false;

    const target = timeline.events.find((event) => event.transaction_id === transactionId);
    if (!target || !isOutstandingLocalMessage(target)) return false;

    options.setTimelineState((state) => {
      const current = state.timelines[key];
      if (!current) return state;
      const items = markLocalMessageRetrySending(current.items, transactionId);
      const sourceItems = current.sourceItems
        ? markLocalMessageRetrySending(current.sourceItems, transactionId)
        : undefined;
      const events = eventItems(items);
      const window = buildTimelineWindow(items, current.hitStart, current.hitEnd);
      setRoomItemIndex(key, items);
      setRoomIndex(key, events);
      const pendingLocalMessages = updatePendingLocalMessage(
        state.pendingLocalMessages,
        key,
        transactionId,
        (event) => ({ ...event, status: "Sending", local_send_state: "Sending" }),
      );
      return {
        pendingLocalMessages,
        timelines: { ...state.timelines, [key]: { ...current, sourceItems, items, events, window } },
      };
    });
    scheduleRetryTimeout(key, transactionId);

    try {
      await options.retryLocalMessage(clientId, roomId, transactionId);
      return true;
    } catch (error) {
      clearRetryTimeout(key, transactionId);
      const message = error instanceof Error ? error.message : String(error);
      options.setTimelineState((state) => {
        const current = state.timelines[key];
        if (!current) return state;
        const items = markLocalMessageRetryFailed(current.items, transactionId, message);
        const sourceItems = current.sourceItems
          ? markLocalMessageRetryFailed(current.sourceItems, transactionId, message)
          : undefined;
        const events = eventItems(items);
        const window = buildTimelineWindow(items, current.hitStart, current.hitEnd);
        setRoomItemIndex(key, items);
        setRoomIndex(key, events);
        const pendingLocalMessages = updatePendingLocalMessage(
          state.pendingLocalMessages,
          key,
          transactionId,
          (event) => ({
            ...event,
            status: { Error: { message } },
            local_send_state: { Error: { message } },
          }),
        );
        return {
          pendingLocalMessages,
          timelines: { ...state.timelines, [key]: { ...current, sourceItems, items, events, window } },
        };
      });
      return false;
    }
  };

  const discardLocalMessage = async (
    clientId: string,
    roomId: string,
    transactionId: string,
  ): Promise<boolean> => {
    const key = options.timelineRoomKey(clientId, roomId);
    const timeline = options.getTimeline(key);
    if (!timeline) return false;
    if (timeline.mode.kind !== "live") return false;

    const target = timeline.events.find((event) => event.transaction_id === transactionId);
    if (!target || !isDiscardableLocalMessage(target)) return false;

    clearRetryTimeout(key, transactionId);

    if (timelineHasRemoteReplacementForLocalEcho(timeline.items, target)) {
      options.setTimelineState((state) => removeLocalMessageFromState(state, key, transactionId));
      return true;
    }

    options.setTimelineState((state) => {
      const current = state.timelines[key];
      if (!current) return state;
      const window = removeTimelineWindowItems(current.window, (item) => (
        item.type === "Event" && localMessageMatchesTransaction(item.event, transactionId)
      ));
      if (window === current.window) return state;
      return {
        pendingLocalMessages: state.pendingLocalMessages,
        timelines: { ...state.timelines, [key]: { ...current, window } },
      };
    });

    try {
      await options.discardLocalMessage(clientId, roomId, transactionId);
    } catch {
      const latest = options.getTimeline(key);
      const localMessageStillPresent = latest?.items.some((item) => (
        item.type === "Event" && localMessageMatchesTransaction(item.event, transactionId)
      )) ?? false;
      if (
        latest
        && (
          (latest.mode.kind === "live" && !localMessageStillPresent)
          || timelineHasRemoteReplacementForLocalEcho(latest.items, target)
        )
      ) {
        options.setTimelineState((state) => removeLocalMessageFromState(state, key, transactionId));
        return true;
      }

      options.setTimelineState((state) => {
        const current = state.timelines[key];
        if (!current) return state;
        const stillPresent = current.items.some((item) => (
          item.type === "Event" && localMessageMatchesTransaction(item.event, transactionId)
        ));
        if (!stillPresent) return state;
        const events = eventItems(current.items);
        const window = buildTimelineWindow(current.items, current.hitStart, current.hitEnd);
        setRoomItemIndex(key, current.items);
        setRoomIndex(key, events);
        return {
          pendingLocalMessages: state.pendingLocalMessages,
          timelines: { ...state.timelines, [key]: { ...current, events, window } },
        };
      });
      return false;
    }

    options.setTimelineState((state) => removeLocalMessageFromState(state, key, transactionId));

    return true;
  };

  const retryFailedMessagesForOpenTimelines = async (): Promise<void> => {
    const timelines = options.getTimelines();
    const roomsByKey = new Map(
      useRoomStore.getState().rooms.map((room) => [
        options.timelineRoomKey(room.client_id, room.room_id),
        room,
      ]),
    );
    const retries: Promise<boolean>[] = [];
    const seen = new Set<string>();

    for (const [key, timeline] of Object.entries(timelines)) {
      const room = roomsByKey.get(key);
      if (!room) continue;
      for (const event of timeline.events) {
        if (!isOutstandingLocalMessage(event) || !event.transaction_id) continue;
        const retryKey = `${room.client_id}:${room.room_id}:${event.transaction_id}`;
        if (seen.has(retryKey)) continue;
        seen.add(retryKey);
        retries.push(retryLocalMessage(room.client_id, room.room_id, event.transaction_id));
      }
    }

    if (retries.length === 0) return;
    await Promise.all(retries);
  };

  return {
    clearAllRetryTimers,
    clearRoomRetryTimers,
    retryLocalMessage,
    discardLocalMessage,
    retryFailedMessagesForOpenTimelines,
    syncLocalMessageTimeoutsForOpenTimelines,
  };
}
