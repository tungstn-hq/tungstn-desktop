import type { TimelineEventData, TimelineSubscription } from "@/core/types";
import type { RoomTimeline } from "./timeline-room-state";
import type { TimelineFocusRequest } from "./timeline-store-diff-actions";
import type { PendingLocalMessagesByRoom } from "./timeline-pending-local-messages";

export type TimelineOpenOutcome = "opened" | "failed" | "cancelled" | "unavailable";

export type TimelineOpenResult = {
  generation?: number;
  subscriptionId: string;
  view?: TimelineSubscription["view"];
  hitStart?: boolean;
  fullyReadEventId?: string | null;
  isMarkedUnread?: boolean;
  readReceipts?: TimelineSubscription["readReceipts"];
} & (
  | Pick<TimelineSubscription, "initialItems" | "initialEvents">
  | { initialEvents: TimelineEventData[]; initialItems?: null }
);

export interface TimelineLifecycleState {
  timelines: Record<string, RoomTimeline>;
  roomOrder: string[];
  focusRequests: Record<string, TimelineFocusRequest>;
  pendingLocalMessages: PendingLocalMessagesByRoom;
}

export type TimelineLifecycleSet = (
  updater: (
    state: TimelineLifecycleState,
  ) => TimelineLifecycleState | Partial<TimelineLifecycleState>,
) => void;

export interface TimelineLifecycleActionsOptions {
  timelineRoomKey: (clientId: string, roomId: string) => string;
  getTimelines: () => Record<string, RoomTimeline>;
  getPendingLocalMessages: () => PendingLocalMessagesByRoom;
  setTimelineState: TimelineLifecycleSet;
  openRoomTimeline: (
    clientId: string,
    roomId: string,
    anchorEventId?: string,
    options?: { forceRefresh?: boolean },
  ) => Promise<TimelineOpenResult>;
  openRoomTimelineAroundEvent: (
    clientId: string,
    roomId: string,
    eventId: string,
  ) => Promise<TimelineOpenResult>;
  closeRoomTimeline: (clientId: string, roomId: string) => Promise<void>;
  unsubscribe: (subscriptionId: string) => Promise<void>;
  touchActiveRoomSubscription?: (clientId: string, roomId: string) => Promise<void>;
  clearRoomQueues: (timelineKey: string) => void;
  clearSkeletonRoomTimers: (timelineKey: string) => void;
  clearRetryRoomTimers: (timelineKey: string) => void;
  onTimelineInstalled?: (clientId: string, roomId: string, generation?: number) => void;
  clearAllQueues: () => void;
  clearAllSkeletonTimers: () => void;
  clearAllRetryTimers: () => void;
  resetPaginationSkeletonRequests: () => void;
}
