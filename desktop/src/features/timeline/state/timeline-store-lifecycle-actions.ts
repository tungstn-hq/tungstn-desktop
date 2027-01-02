import { CoreCommandError } from "@/core/bridge/common";
import {
  clearTimelineInternPool,
  eventItems,
  normalizeTimelineItem,
} from "@/features/timeline/model/timeline-normalize";
import {
  buildInitialTimelineWindow,
  canReuseLiveTimelinePresentation,
  eventTimelineMode,
  liveTimelineMode,
  syncTimelineWindowMeta,
  timelineBoundaryFlagsFromWindow,
  timelineContainsEventId,
  touchRoomOrder,
} from "./timeline-room-state";
import {
  filterFocusedTimelineItems,
  mergePendingLocalMessagesIntoLiveItems,
  setPendingLocalMessagesForRoom,
  updatePendingLocalMessagesForItems,
} from "./timeline-pending-local-messages";
import { buildAroundSkeletonWindow } from "./timeline-skeleton-ranges";
import { liveHandoverWindow } from "./timeline-live-handover";
import {
  clearAllRoomIndexes,
  clearRoomIndex,
  setRoomIndex,
  setRoomItemIndex,
} from "./timeline-store-items";
import { pruneInactiveTimelineCache } from "./timeline-store-lifecycle-cache";
import type { TimelineLifecycleActionsOptions, TimelineOpenOutcome, TimelineOpenResult } from "./timeline-store-lifecycle-types";
import { makeTimelineView, useTimelineReadReceiptsStore } from "./timeline-read-receipts-store";

const TIMELINE_CLOSE_GRACE_MS = 1000;

function subscriptionItems(opened: TimelineOpenResult) {
  const { initialItems, initialEvents } = opened;
  if (initialEvents && !initialItems?.length) {
    return initialEvents.map((event) => normalizeTimelineItem({ type: "Event", event }));
  }
  if (!initialItems) throw new Error("Timeline subscription is missing its initial snapshot");
  return initialItems.map(normalizeTimelineItem);
}

export function createTimelineLifecycleActions(options: TimelineLifecycleActionsOptions) {
  const timelineSubscriptionIds = new Map<string, string>();
  const roomIdentityByKey = new Map<string, { clientId: string; roomId: string }>();
  const focusedOpens = new Map<string, number>();
  const timelineOpenVersions = new Map<string, number>();
  let nextOpenVersion = 0;
  const pendingCloseTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const liveOpenPromises = new Map<string, Promise<TimelineOpenOutcome>>();
  const liveOpenWaiters = new Map<string, Set<(outcome: TimelineOpenOutcome) => void>>();

  const settleLiveOpenWaiters = (timelineKey: string, outcome: TimelineOpenOutcome): void => {
    const waiters = liveOpenWaiters.get(timelineKey);
    if (!waiters) return;
    liveOpenWaiters.delete(timelineKey);
    for (const resolve of waiters) resolve(outcome);
  };

  const bumpTimelineOpenVersion = (roomId: string): number => {
    const next = ++nextOpenVersion;
    timelineOpenVersions.set(roomId, next);
    return next;
  };

  const isCurrentTimelineOpenVersion = (roomId: string, version: number): boolean => (
    timelineOpenVersions.get(roomId) === version
  );

  const invalidateTimelineOpen = (clientId: string, roomId: string): void => {
    const key = options.timelineRoomKey(clientId, roomId);
    liveOpenPromises.delete(key);
    settleLiveOpenWaiters(key, "cancelled");
    bumpTimelineOpenVersion(key);
  };

  const cancelPendingTimelineClose = (roomId: string): boolean => {
    const timer = pendingCloseTimers.get(roomId);
    if (!timer) return false;
    clearTimeout(timer);
    pendingCloseTimers.delete(roomId);
    return true;
  };

  const scheduleTimelineClose = (clientId: string, roomId: string) => {
    const key = options.timelineRoomKey(clientId, roomId);
    cancelPendingTimelineClose(key);
    pendingCloseTimers.set(key, setTimeout(() => {
      pendingCloseTimers.delete(key);
      liveOpenPromises.delete(key);
      settleLiveOpenWaiters(key, "cancelled");
      bumpTimelineOpenVersion(key);

      const subscriptionId = timelineSubscriptionIds.get(key);
      if (subscriptionId) {
        timelineSubscriptionIds.delete(key);
        void options.unsubscribe(subscriptionId).catch(() => undefined);
      } else {
        void options.closeRoomTimeline(clientId, roomId).catch(() => undefined);
      }
      useTimelineReadReceiptsStore.getState().clearView(makeTimelineView(clientId, roomId));

      pruneInactiveTimelineCache({
        setTimelineState: options.setTimelineState,
        clearRoomQueues: options.clearRoomQueues,
        clearSkeletonRoomTimers: options.clearSkeletonRoomTimers,
        cancelPendingTimelineClose,
        unsubscribeTimeline: (timelineKey) => {
          const evictedSubscriptionId = timelineSubscriptionIds.get(timelineKey);
          if (!evictedSubscriptionId) return;
          timelineSubscriptionIds.delete(timelineKey);
          void options.unsubscribe(evictedSubscriptionId).catch(() => undefined);
        },
        clearRoomReadReceipts: (timelineKey) => {
          const identity = roomIdentityByKey.get(timelineKey);
          if (identity) {
            roomIdentityByKey.delete(timelineKey);
            useTimelineReadReceiptsStore
              .getState()
              .clearRoom(identity.clientId, identity.roomId);
            return;
          }
          const separator = timelineKey.indexOf(":");
          if (separator > 0) {
            useTimelineReadReceiptsStore
              .getState()
              .clearRoom(timelineKey.slice(0, separator), timelineKey.slice(separator + 1));
          }
        },
      });
    }, TIMELINE_CLOSE_GRACE_MS));
  };

  const openTimeline = async (
    clientId: string,
    roomId: string,
    actionOptions?: { forceRefresh?: boolean; preserveHistory?: boolean },
  ): Promise<TimelineOpenOutcome> => {
    const key = options.timelineRoomKey(clientId, roomId);
    roomIdentityByKey.set(key, { clientId, roomId });
    const cancelledPendingClose = cancelPendingTimelineClose(key);
    const inFlightOpen = liveOpenPromises.get(key);
    if (inFlightOpen) return inFlightOpen;

    const existingBeforeOpen = options.getTimelines()[key];
    const requestedForceRefresh = actionOptions?.forceRefresh === true;
    const requestedPreserveHistory = actionOptions?.preserveHistory === true;
    if (
      cancelledPendingClose
      && timelineSubscriptionIds.has(key)
      && !focusedOpens.has(key)
      && existingBeforeOpen?.lifecycle === "ready"
      && !existingBeforeOpen.openError
      && existingBeforeOpen.mode.kind === "live"
      && existingBeforeOpen.hitEnd
      && existingBeforeOpen.generation !== undefined
      && !requestedForceRefresh
      && !requestedPreserveHistory
    ) {
      options.setTimelineState((state) => (
        state.roomOrder.at(-1) === key
          ? state
          : { roomOrder: touchRoomOrder(state.roomOrder, key) }
      ));
      void options.touchActiveRoomSubscription?.(clientId, roomId).catch(() => undefined);
      return "opened";
    }

    const openPromise = (async (): Promise<TimelineOpenOutcome> => {
      const existing = options.getTimelines()[key];
      const openVersion = bumpTimelineOpenVersion(key);
      const preserveHistory = actionOptions?.preserveHistory === true && existing?.mode.kind === "event";
      const anchorEventId = preserveHistory
        ? existing.window.activeEvents.find((event) => event.remote_event_id)?.remote_event_id ?? undefined : undefined;
      const focusedPresentationKey = existing?.mode.kind === "event" ? `${roomId}:event:${existing.mode.eventId}` : undefined;
      const presentationKey = preserveHistory ? existing.presentationKey ?? focusedPresentationKey : undefined;
      const forceRefresh = actionOptions?.forceRefresh === true;
      const reuseCachedPresentation = preserveHistory || canReuseLiveTimelinePresentation(existing, forceRefresh);

      console.info(reuseCachedPresentation ? "[timeline-cache] hit" : "[timeline-cache] miss", {
        clientId,
        roomId,
        ...(reuseCachedPresentation ? { events: existing.events.length } : {}),
      });

      const openingItems = reuseCachedPresentation ? existing.items : [];
      const openingWindow = preserveHistory ? existing.window : reuseCachedPresentation
        ? syncTimelineWindowMeta(existing.window, {
          hitStart: existing.hitStart,
          hitEnd: true,
        })
        : buildInitialTimelineWindow([], false, true);
      const openingBoundary = timelineBoundaryFlagsFromWindow(openingWindow, openingItems);

      options.setTimelineState((state) => ({
        timelines: {
          ...state.timelines,
          [key]: {
            sourceItems: reuseCachedPresentation
              ? (existing.sourceItems ?? openingItems)
              : [],
            items: openingItems,
            events: reuseCachedPresentation ? existing.events : [],
            window: openingWindow,
            ...openingBoundary,
            lifecycle: reuseCachedPresentation ? "warm-refreshing" : "cold-opening",
            mode: preserveHistory ? existing.mode : liveTimelineMode(),
            generation: existing?.generation,
            fullyReadEventId: existing?.fullyReadEventId ?? null,
            isMarkedUnread: existing?.isMarkedUnread ?? false,
            presentationKey: presentationKey,
          },
        },
        roomOrder: touchRoomOrder(state.roomOrder, key),
      }));

      try {
        let opened: TimelineOpenResult;
        if (forceRefresh) {
          opened = await options.openRoomTimeline(clientId, roomId, anchorEventId, { forceRefresh: true });
        } else if (anchorEventId) {
          opened = await options.openRoomTimeline(clientId, roomId, anchorEventId);
        } else {
          opened = await options.openRoomTimeline(clientId, roomId);
        }
        if (!isCurrentTimelineOpenVersion(key, openVersion)) {
          void options.unsubscribe(opened.subscriptionId).catch(() => undefined);
          return "cancelled";
        }
        const previousSubscriptionId = timelineSubscriptionIds.get(key);
        if (previousSubscriptionId && previousSubscriptionId !== opened.subscriptionId) {
          void options.unsubscribe(previousSubscriptionId).catch(() => undefined);
        }
        timelineSubscriptionIds.set(key, opened.subscriptionId);

        const initialItems = subscriptionItems(opened);
        const keepCachedEvents = reuseCachedPresentation && initialItems.length === 0;
        // `sourceItems` must always mirror the active Rust projection snapshot for
        // `opened.generation`. Retaining an older generation's items in `sourceItems`
        // desynchronizes positional diffs and duplicates rows across reopens.
        const nextSourceItems = initialItems;
        const displayedSourceItems = keepCachedEvents
          ? (existing?.items ?? existing?.sourceItems ?? [])
          : initialItems;
        const roomPending = updatePendingLocalMessagesForItems(
          options.getPendingLocalMessages()[key],
          displayedSourceItems,
        );
        const nextItems = mergePendingLocalMessagesIntoLiveItems(displayedSourceItems, roomPending);
        const nextEvents = eventItems(nextItems);
        const preservedEmptyHitStart = keepCachedEvents && nextItems.length === 0
          ? (existing?.hitStart ?? false)
          : false;
        const nextHitStart = opened.hitStart === true ? true : preservedEmptyHitStart;
        const nextWindow = preserveHistory
          ? liveHandoverWindow(options.getTimelines()[key] ?? existing, nextItems)
          : keepCachedEvents && existing?.window
          ? syncTimelineWindowMeta(existing.window, { hitStart: nextHitStart, hitEnd: true })
          : buildInitialTimelineWindow(nextItems, nextHitStart, true);
        const nextBoundary = timelineBoundaryFlagsFromWindow(nextWindow, nextItems);

        if (keepCachedEvents) {
          console.info("[timeline-cache] retained", { roomId, events: nextEvents.length });
        }
        if (import.meta.env.DEV) {
          const stateCount = nextEvents.filter((e) => e.content.type === "State").length;
          const redactedCount = nextEvents.filter((e) => e.content.type === "Redacted").length;
          console.debug("[timeline:open] resolved", {
            roomId: roomId.slice(0, 20),
            initialFromBackend: nextEvents.length,
            total: nextEvents.length,
            state: stateCount,
            redacted: redactedCount,
            visible: nextEvents.length - stateCount - redactedCount,
            keepCached: keepCachedEvents,
          });
        }

        options.setTimelineState((state) => ({
          pendingLocalMessages: setPendingLocalMessagesForRoom(
            state.pendingLocalMessages,
            key,
            roomPending,
          ),
          timelines: {
            ...state.timelines,
            [key]: {
              sourceItems: nextSourceItems,
              items: nextItems,
              events: nextEvents,
              window: nextWindow,
              ...nextBoundary,
              lifecycle: "ready",
              mode: liveTimelineMode(),
              generation: opened.generation,
              fullyReadEventId: opened.fullyReadEventId !== undefined
                ? opened.fullyReadEventId
                : (state.timelines[key]?.fullyReadEventId ?? existing?.fullyReadEventId ?? null),
              isMarkedUnread: opened.isMarkedUnread !== undefined
                ? opened.isMarkedUnread
                : (state.timelines[key]?.isMarkedUnread ?? existing?.isMarkedUnread ?? false),
              presentationKey: presentationKey,
            },
          },
          roomOrder: touchRoomOrder(state.roomOrder, key),
        }));

        setRoomItemIndex(key, nextItems);
        setRoomIndex(key, nextEvents);
        if (typeof opened.generation === "number") {
          useTimelineReadReceiptsStore.getState().seedView(
            opened.view ?? makeTimelineView(clientId, roomId),
            opened.generation,
            opened.readReceipts,
          );
        }
        options.onTimelineInstalled?.(clientId, roomId, opened.generation);
        return "opened";
      } catch (error) {
        if (!isCurrentTimelineOpenVersion(key, openVersion)) return "cancelled";
        console.error("Failed to open timeline:", error);
        options.setTimelineState((state) => {
          const current = state.timelines[key];
          if (!current) return state;
          return {
            timelines: { ...state.timelines, [key]: { ...(existing ?? current), lifecycle: "ready", openError: true } },
            roomOrder: touchRoomOrder(state.roomOrder, key),
          };
        });
        options.onTimelineInstalled?.(clientId, roomId, existing?.generation);
        return "failed";
      }
    })();

    liveOpenPromises.set(key, openPromise);
    try {
      return await openPromise;
    } finally {
      if (liveOpenPromises.get(key) === openPromise) {
        liveOpenPromises.delete(key);
      }
    }
  };

  const cancelFocusedOpen = (clientId: string, roomId: string) => {
    const key = options.timelineRoomKey(clientId, roomId);
    const version = focusedOpens.get(key);
    if (version === undefined || !isCurrentTimelineOpenVersion(key, version)) return;
    invalidateTimelineOpen(clientId, roomId);
    // While the focused open is in flight the previous subscription and its
    // rows are still installed. Make that viewport available for restoration.
    options.setTimelineState(state => {
      const timeline = state.timelines[key];
      if (!timeline) return state;
      return { timelines: { ...state.timelines, [key]: { ...timeline, lifecycle: "ready" } } };
    });
  };

  const openTimelineAroundEvent = async (
    clientId: string,
    roomId: string,
    eventId: string,
  ): Promise<TimelineOpenOutcome> => {
    const key = options.timelineRoomKey(clientId, roomId);
    roomIdentityByKey.set(key, { clientId, roomId });
    cancelPendingTimelineClose(key);
    liveOpenPromises.delete(key);
    settleLiveOpenWaiters(key, "cancelled");
    const openVersion = bumpTimelineOpenVersion(key);
    focusedOpens.set(key, openVersion);
    const existing = options.getTimelines()[key];

    options.clearRoomQueues(key);
    options.clearSkeletonRoomTimers(key);

    const existingHasTarget = timelineContainsEventId(existing, eventId);
    const openingWindow = existingHasTarget
      ? buildInitialTimelineWindow(
        existing?.items ?? [],
        false,
        false,
        eventId,
      )
      : buildAroundSkeletonWindow(key, eventId);

    options.setTimelineState((state) => ({
      timelines: {
        ...state.timelines,
        [key]: {
          sourceItems: existing?.sourceItems ?? existing?.items ?? [],
          items: existing?.items ?? [],
          events: existing?.events ?? [],
          window: existing?.window ?? openingWindow,
          hitStart: existing?.hitStart ?? false,
          hitEnd: existing?.hitEnd ?? false,
          lifecycle: existing ? "warm-refreshing" : "cold-opening",
          mode: existing?.mode ?? eventTimelineMode(eventId),
          presentationKey: existing?.presentationKey,
          generation: existing?.generation,
          fullyReadEventId: existing?.fullyReadEventId ?? null,
          isMarkedUnread: existing?.isMarkedUnread ?? false,
        },
      },
      roomOrder: touchRoomOrder(state.roomOrder, key),
    }));

    try {
      const opened = await options.openRoomTimelineAroundEvent(clientId, roomId, eventId);
      if (!isCurrentTimelineOpenVersion(key, openVersion)) {
        void options.unsubscribe(opened.subscriptionId).catch(() => undefined);
        return "cancelled";
      }

      const previousSubscriptionId = timelineSubscriptionIds.get(key);
      if (previousSubscriptionId && previousSubscriptionId !== opened.subscriptionId) {
        void options.unsubscribe(previousSubscriptionId).catch(() => undefined);
      }
      timelineSubscriptionIds.set(key, opened.subscriptionId);

      const nextSourceItems = subscriptionItems(opened);
      const roomPending = updatePendingLocalMessagesForItems(
        options.getPendingLocalMessages()[key],
        nextSourceItems,
      );
      const nextItems = filterFocusedTimelineItems(nextSourceItems, eventId);
      const nextEvents = eventItems(nextItems);
      const nextHitStart = opened.hitStart === true;
      const nextWindow = buildInitialTimelineWindow(nextItems, nextHitStart, false, eventId);
      const nextBoundary = timelineBoundaryFlagsFromWindow(nextWindow, nextItems);

      options.setTimelineState((state) => ({
        pendingLocalMessages: setPendingLocalMessagesForRoom(
          state.pendingLocalMessages,
          key,
          roomPending,
        ),
        timelines: {
          ...state.timelines,
          [key]: {
            sourceItems: nextSourceItems,
            items: nextItems,
            events: nextEvents,
            window: nextWindow,
            hitStart: nextBoundary.hitStart,
            hitEnd: false,
            lifecycle: "ready",
            mode: eventTimelineMode(eventId),
            generation: opened.generation,
            fullyReadEventId: opened.fullyReadEventId !== undefined
              ? opened.fullyReadEventId
              : (state.timelines[key]?.fullyReadEventId ?? existing?.fullyReadEventId ?? null),
            isMarkedUnread: opened.isMarkedUnread !== undefined
              ? opened.isMarkedUnread
              : (state.timelines[key]?.isMarkedUnread ?? existing?.isMarkedUnread ?? false),
          },
        },
        roomOrder: touchRoomOrder(state.roomOrder, key),
      }));

      setRoomItemIndex(key, nextItems);
      setRoomIndex(key, nextEvents);
      if (typeof opened.generation === "number") {
        useTimelineReadReceiptsStore.getState().seedView(
          opened.view ?? makeTimelineView(clientId, roomId),
          opened.generation,
          opened.readReceipts,
        );
      }
      options.onTimelineInstalled?.(clientId, roomId, opened.generation);
      return "opened";
    } catch (error) {
      if (!isCurrentTimelineOpenVersion(key, openVersion)) return "cancelled";
      const unavailable = error instanceof CoreCommandError && error.httpStatusCode === 404
        && error.matrixErrorCode === "M_NOT_FOUND";
      console.error("Failed to open focused timeline:", error);
      options.setTimelineState((state) => {
        const current = state.timelines[key];
        if (!current) return state;
        return {
          timelines: { ...state.timelines, [key]: { ...current, lifecycle: "ready", openError: !unavailable } },
          roomOrder: touchRoomOrder(state.roomOrder, key),
        };
      });
      options.onTimelineInstalled?.(clientId, roomId, existing?.generation);
      return unavailable ? "unavailable" : "failed";
    } finally {
      if (focusedOpens.get(key) === openVersion) focusedOpens.delete(key);
    }
  };

  const resyncOpenTimelines = async (clientId: string): Promise<void> => {
    const prefix = `${clientId}:`;
    const entries = Object.entries(options.getTimelines())
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, timeline]) => ({
        roomId: key.slice(prefix.length),
        mode: timeline.mode,
      }));

    await Promise.all(entries.map((entry) => (
      entry.mode.kind === "live"
        ? openTimeline(clientId, entry.roomId, { forceRefresh: true })
        : openTimelineAroundEvent(clientId, entry.roomId, entry.mode.eventId)
    )));
  };

  const closeTimeline = async (clientId: string, roomId: string): Promise<void> => {
    scheduleTimelineClose(clientId, roomId);
  };

  const clearRoom = (clientId: string, roomId: string): void => {
    const key = options.timelineRoomKey(clientId, roomId);
    roomIdentityByKey.delete(key);
    bumpTimelineOpenVersion(key);
    cancelPendingTimelineClose(key);
    liveOpenPromises.delete(key);
    settleLiveOpenWaiters(key, "cancelled");
    clearRoomIndex(key);
    useTimelineReadReceiptsStore.getState().clearRoom(clientId, roomId);
    options.clearRoomQueues(key);
    options.clearRetryRoomTimers(key);
    const subscriptionId = timelineSubscriptionIds.get(key);
    if (subscriptionId) {
      timelineSubscriptionIds.delete(key);
      void options.unsubscribe(subscriptionId).catch(() => undefined);
    }
    options.clearSkeletonRoomTimers(key);
    options.setTimelineState((state) => {
      const { [key]: _timeline, ...timelines } = state.timelines;
      const { [key]: _focusRequest, ...focusRequests } = state.focusRequests;
      const { [key]: _pending, ...pendingLocalMessages } = state.pendingLocalMessages;
      const roomOrder = state.roomOrder.filter((id) => id !== key);
      return { timelines, focusRequests, pendingLocalMessages, roomOrder };
    });
  };

  const clearAll = (): void => {
    options.resetPaginationSkeletonRequests();
    clearAllRoomIndexes();
    roomIdentityByKey.clear();
    useTimelineReadReceiptsStore.getState().clearAll();
    timelineOpenVersions.clear();
    liveOpenPromises.clear();
    for (const key of Array.from(liveOpenWaiters.keys())) {
      settleLiveOpenWaiters(key, "cancelled");
    }
    for (const timer of pendingCloseTimers.values()) clearTimeout(timer);
    pendingCloseTimers.clear();
    for (const subscriptionId of timelineSubscriptionIds.values()) {
      void options.unsubscribe(subscriptionId).catch(() => undefined);
    }
    timelineSubscriptionIds.clear();
    options.clearAllQueues();
    options.clearAllSkeletonTimers();
    options.clearAllRetryTimers();
    clearTimelineInternPool();
    options.setTimelineState(() => ({
      timelines: {},
      focusRequests: {},
      pendingLocalMessages: {},
      roomOrder: [],
    }));
  };

  const waitForLiveOpen = (timelineKey: string): Promise<TimelineOpenOutcome> => {
    const inFlightOpen = liveOpenPromises.get(timelineKey);
    if (!inFlightOpen) return Promise.resolve("cancelled");
    return new Promise<TimelineOpenOutcome>((resolve) => {
      const waiters = liveOpenWaiters.get(timelineKey) ?? new Set();
      waiters.add(resolve);
      liveOpenWaiters.set(timelineKey, waiters);
      void inFlightOpen.then((outcome) => {
        if (waiters.delete(resolve)) {
          if (waiters.size === 0 && liveOpenWaiters.get(timelineKey) === waiters) {
            liveOpenWaiters.delete(timelineKey);
          }
          resolve(outcome);
        }
      });
    });
  };

  return { clearAll, clearRoom, closeTimeline, cancelFocusedOpen, invalidateTimelineOpen, openTimeline, openTimelineAroundEvent, resyncOpenTimelines, waitForLiveOpen };
}
