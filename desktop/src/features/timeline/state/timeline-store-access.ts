import type { TimelineOpenOutcome } from "./timeline-store-lifecycle-types";
import { useThreadReader, closeThread, receiveThreadDiffs, threadRootChanged } from "./thread-reader";
import {
  applyTimelineReadReceiptsUpdated,
  clearTimelineReadReceiptsForClient,
} from "./timeline-read-receipts-store";
import { useShallow } from "zustand/react/shallow";
import type {
  TimelineDiff,
  TimelineEventData,
  TimelineItemData,
  TimelinePaginationReason,
} from "@/core/types";
import { timelineRoomKey, type TimelineMode, useTimelineStore } from "./timeline-store";
import {
  timelineLifecycleIsRefreshing,
  timelinePresentationIsPending,
  type TimelineLifecycle,
} from "./timeline-room-state";

const EMPTY_EVENTS: TimelineEventData[] = [];
const EMPTY_ITEMS: TimelineItemData[] = [];
const LIVE_TIMELINE_MODE: TimelineMode = { kind: "live" };

export interface TimelineFocusRequestView {
  eventId: string;
  viewportOffset?: number;
  restoreLatest?: boolean;
  exact?: boolean;
  nonce: number;
}

interface TimelineRoomViewSource {
  generation?: number;
  fullyReadEventId?: string | null;
  isMarkedUnread?: boolean;
  items: TimelineItemData[];
  events: TimelineEventData[];
  window: {
    activeItems: TimelineItemData[];
    activeEvents: TimelineEventData[];
    loadingBefore: boolean;
    loadingAfter: boolean;
    sequence?: number;
    queuedBefore?: boolean;
    queuedAfter?: boolean;
    mutationMode?: string;
    skeletonRanges?: { size: number };
  };
  hitStart: boolean;
  hitEnd: boolean;
  lifecycle: TimelineLifecycle;
  mode: TimelineMode;
  presentationKey?: string;
  domMutationPaused?: boolean;
  openError?: boolean;
}

export interface TimelineRoomViewState {
  generation?: number;
  fullyReadEventId: string | null;
  isMarkedUnread: boolean;
  items: TimelineItemData[];
  events: TimelineEventData[];
  revealRevision: string;
  revealReady: boolean;
  openError: boolean;
  renderItems: TimelineItemData[];
  renderEvents: TimelineEventData[];
  isRefreshing: boolean;
  presentationPending: boolean;
  backPaginating: boolean;
  forwardPaginating: boolean;
  hitStart: boolean;
  hitEnd: boolean;
  mode: TimelineMode;
  isViewingHistory: boolean;
  focusedEventId: string | null;
  viewKey: string;
  focusRequest: TimelineFocusRequestView | undefined;
}

export interface TimelineRoomActions {
  openTimeline: (
    clientId: string,
    roomId: string,
    options?: { forceRefresh?: boolean; preserveHistory?: boolean },
  ) => Promise<TimelineOpenOutcome>;
  openTimelineAroundEvent: (clientId: string, roomId: string, eventId: string) => Promise<TimelineOpenOutcome>;
  closeTimeline: (clientId: string, roomId: string) => Promise<void>;
  paginateBackward: (
    clientId: string,
    roomId: string,
    options?: { reason?: TimelinePaginationReason; minSkeletonHeightPx?: number },
  ) => Promise<boolean>;
  paginateForward: (
    clientId: string,
    roomId: string,
    options?: { reason?: TimelinePaginationReason; minSkeletonHeightPx?: number },
  ) => Promise<boolean>;
  unpaginateAroundScrollToken: (
    clientId: string,
    roomId: string,
    backwards: boolean,
    scrollToken: string,
  ) => void;
  revealLoadedEvent: (clientId: string, roomId: string, eventId: string) => boolean;
  requestEventFocus: (clientId: string, roomId: string, eventId: string, viewportOffset?: number, restoreLatest?: boolean, exact?: boolean) => void;
  clearEventFocusRequest: (clientId: string, roomId: string, nonce?: number) => void;
  redactMessage: (clientId: string, roomId: string, eventId: string) => Promise<void>;
}

export interface TimelineCoreEventActions {
  threadRootChanged: typeof threadRootChanged;
  applyThreadDiffs: typeof receiveThreadDiffs;
  applyDiffs: (clientId: string, roomId: string, diffs: TimelineDiff[], generation?: number) => void;
  applyReadReceiptsUpdated: typeof applyTimelineReadReceiptsUpdated;
  applyRoomReadMarkerUpdated: (clientId: string, roomId: string, eventId: string) => void;
  resyncOpenTimelines: (clientId: string) => Promise<void>;
  retryFailedMessagesForOpenTimelines: () => Promise<void>;
  syncLocalMessageTimeoutsForOpenTimelines: () => void;
}

export type TimelineOpenAction = TimelineRoomActions["openTimeline"];
export type TimelineRetryLocalMessageAction = (
  clientId: string,
  roomId: string,
  transactionId: string,
) => Promise<boolean>;
export type TimelineDiscardLocalMessageAction = TimelineRetryLocalMessageAction;

export function buildTimelineRoomViewState(params: {
  roomId: string;
  timeline?: TimelineRoomViewSource;
  focusRequest?: TimelineFocusRequestView;
}): TimelineRoomViewState {
  const timeline = params.timeline;
  const items = timeline?.items ?? EMPTY_ITEMS;
  const events = timeline?.events ?? EMPTY_EVENTS;
  const mode = timeline?.mode ?? LIVE_TIMELINE_MODE;
  const lifecycle = timeline?.lifecycle ?? "cold-opening";
  const isViewingHistory = mode.kind === "event" || !(timeline?.hitEnd ?? true);
  const focusedEventId = mode.kind === "event" ? mode.eventId : null;
  const viewKey = timeline?.presentationKey ?? (mode.kind === "event"
    ? `${params.roomId}:event:${mode.eventId}`
    : `${params.roomId}:live`);

  return {
    generation: timeline?.generation,
    fullyReadEventId: timeline?.fullyReadEventId ?? null,
    isMarkedUnread: timeline?.isMarkedUnread ?? false,
    items,
    events,
    revealRevision: `${timeline?.window.sequence ?? 0}:${timeline?.domMutationPaused ?? false}`,
    revealReady: Boolean(timeline && lifecycle === "ready" && !timeline.domMutationPaused
      && !timeline.window.loadingBefore && !timeline.window.loadingAfter
      && !timeline.window.queuedBefore && !timeline.window.queuedAfter
      && (!timeline.window.mutationMode || timeline.window.mutationMode === "normal")
      && !timeline.window.skeletonRanges?.size),
    openError: timeline?.openError ?? false,
    renderItems: timeline?.window.activeItems ?? items,
    renderEvents: timeline?.window.activeEvents ?? events,
    isRefreshing: timelineLifecycleIsRefreshing(lifecycle),
    presentationPending: timelinePresentationIsPending(lifecycle),
    backPaginating: timeline?.window.loadingBefore ?? false,
    forwardPaginating: timeline?.window.loadingAfter ?? false,
    hitStart: timeline?.hitStart ?? false,
    hitEnd: timeline?.hitEnd ?? true,
    mode,
    isViewingHistory,
    focusedEventId,
    viewKey,
    focusRequest: params.focusRequest,
  };
}

export function useNotificationTimelineScope(clientId: string | null, roomId: string | null) {
  const key = clientId && roomId ? timelineRoomKey(clientId, roomId) : "";
  const generation = useTimelineStore((state) => state.timelines[key]?.generation);
  const root = useThreadReader((state) => {
    const reader = state.reader;
    if (!reader || reader.generation === undefined || reader.target.clientId !== clientId ||
        reader.target.roomId !== roomId || reader.target.parentGeneration !== generation) return null;
    return reader.target.scope.root_event_id;
  });
  return { activeThreadRootId: root };
}

export function useTimelineRoomViewState(clientId: string, roomId: string): TimelineRoomViewState {
  const timelineKey = clientId ? timelineRoomKey(clientId, roomId) : roomId;
  return useTimelineStore(useShallow((state) => buildTimelineRoomViewState({
    roomId,
    timeline: state.timelines[timelineKey],
    focusRequest: state.focusRequests[timelineKey],
  })));
}

export function useTimelineRoomActions(): TimelineRoomActions {
  return useTimelineStore(useShallow((state) => ({
    openTimeline: state.openTimeline,
    openTimelineAroundEvent: state.openTimelineAroundEvent,
    closeTimeline: state.closeTimeline,
    paginateBackward: state.paginateBackward,
    paginateForward: state.paginateForward,
    unpaginateAroundScrollToken: state.unpaginateAroundScrollToken,
    revealLoadedEvent: state.revealLoadedEvent,
    requestEventFocus: state.requestEventFocus,
    clearEventFocusRequest: state.clearEventFocusRequest,
    redactMessage: state.redactMessage,
  })));
}

export function useTimelineCoreEventActions(): TimelineCoreEventActions {
  return useTimelineStore(useShallow((state) => ({
    applyDiffs: state.applyDiffs,
    applyReadReceiptsUpdated: applyTimelineReadReceiptsUpdated,
    applyRoomReadMarkerUpdated: state.applyRoomReadMarkerUpdated,
    threadRootChanged,
    applyThreadDiffs: receiveThreadDiffs,
    resyncOpenTimelines: state.resyncOpenTimelines,
    retryFailedMessagesForOpenTimelines: state.retryFailedMessagesForOpenTimelines,
    syncLocalMessageTimeoutsForOpenTimelines: state.syncLocalMessageTimeoutsForOpenTimelines,
  })));
}

export { clearTimelineReadReceiptsForClient };

export function useTimelineOpenAction(): TimelineOpenAction {
  return useTimelineStore((state) => state.openTimeline);
}

export function useTimelineRetryLocalMessageAction(): TimelineRetryLocalMessageAction {
  return useTimelineStore((state) => state.retryLocalMessage);
}

export function useTimelineDiscardLocalMessageAction(): TimelineDiscardLocalMessageAction {
  return useTimelineStore((state) => state.discardLocalMessage);
}

export function useTimelineSyncLocalMessageTimeoutsAction(): () => void {
  return useTimelineStore((state) => state.syncLocalMessageTimeoutsForOpenTimelines);
}

export function clearAllTimelines(): void {
  const reader = useThreadReader.getState().reader;
  if (reader) closeThread(reader.target);
  useTimelineStore.getState().clearAll();
}

export function requestTimelineEventFocus(clientId: string, roomId: string, eventId: string, viewportOffset?: number, restoreLatest?: boolean, exact?: boolean): void {
  useTimelineStore.getState().requestEventFocus(clientId, roomId, eventId, viewportOffset, restoreLatest, exact);
}

export function getTimelineEventFocus(clientId: string, roomId: string): TimelineFocusRequestView | undefined {
  return useTimelineStore.getState().focusRequests[timelineRoomKey(clientId, roomId)];
}

export function cancelTimelinePlacement(clientId: string, roomId: string): void {
  const timeline = useTimelineStore.getState();
  if (timeline.focusRequests[timelineRoomKey(clientId, roomId)]) {
    timeline.cancelFocusedOpen(clientId, roomId);
    timeline.clearEventFocusRequest(clientId, roomId);
  }
}

export function clearTimelineEventFocus(clientId: string, roomId: string): void {
  useTimelineStore.getState().clearEventFocusRequest(clientId, roomId);
}

export function subscribeTimelineFocus(listener: () => void): () => void {
  return useTimelineStore.subscribe((state, previous) => {
    if (state.focusRequests !== previous.focusRequests) listener();
  });
}

export interface WarmTimelineSnapshot {
  warmRoomKeys: ReadonlySet<string>;
  recentRoomIds: readonly string[];
}

export function getWarmTimelineSnapshot(clientId: string): WarmTimelineSnapshot {
  const state = useTimelineStore.getState();
  const prefix = `${clientId}:`;
  const warmRoomKeys = new Set<string>();
  for (const [key, timeline] of Object.entries(state.timelines)) {
    if (timeline.lifecycle === "ready" && !timeline.openError && key.startsWith(prefix)) {
      warmRoomKeys.add(key);
    }
  }
  const recentRoomIds: string[] = [];
  for (let index = state.roomOrder.length - 1; index >= 0; index -= 1) {
    const key = state.roomOrder[index];
    if (key && key.startsWith(prefix)) {
      recentRoomIds.push(key.slice(prefix.length));
    }
  }
  return { warmRoomKeys, recentRoomIds };
}
