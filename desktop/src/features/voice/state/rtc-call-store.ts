import { create } from "zustand";
import * as eventBridge from "@/core/bridge/events";
import * as roomBridge from "@/core/bridge/rooms";
import * as voipBridge from "@/core/bridge/voip";
import { useVoiceStore } from "./voice-store";
import { fetchCallPresentationProfile } from "../calls/call-ringing";
import { startIncomingRingtone, stopCallSounds } from "../calls/call-sounds";
import { wasRoomRecentlyLeft } from "../calls/call-lifecycle";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";
import { registerActiveWorkspaceResetter } from "@/stores/active-workspace-reset-registry";
import type { MemberInfo, RoomSummary, RtcCallIntent } from "@/core/types";
import {
  addLocallyDeclinedNotificationId,
  incomingRingtoneKey,
  isVoiceJoinActive,
  shouldIgnoreIncomingNotification,
  type RtcCallSession,
} from "./rtc-call-store-model";
import {
  clearMembershipCallSuppressionsForRoom,
  isMembershipCallSuppressed,
  resetMembershipCallSuppressions,
  suppressMembershipCall,
} from "./rtc-call-membership-suppression";

export type { RtcCallSession } from "./rtc-call-store-model";
interface RtcCallState {
  call: RtcCallSession | null;
  locallyDeclinedNotificationEventIds: ReadonlySet<string>;
  acceptCall: () => Promise<void>;
  rejectCall: () => Promise<void>;
  applyIncoming: (
    clientId: string,
    roomId: string,
    notificationEventId: string,
    callerId: string,
    lifetimeMs: number,
    notificationKind?: "rtc" | "legacy",
    callIntent?: RtcCallIntent | null,
  ) => void;
  applyDeclined: (notificationEventId: string) => void;
  refreshDirectRoomCall: (
    clientId: string,
    roomId: string,
    options?: { fromMembershipChange?: boolean },
  ) => Promise<void>;
  clearRoomCall: (roomId: string) => void;
  reset: () => void;
}

interface InFlightIncomingCall {
  roomId: string;
  clientId: string;
  notificationEventId: string;
  notificationKind: "rtc" | "legacy";
  epoch: number;
}

let _incomingExpiryTimer: number | null = null;
let _incomingRingtoneKey: string | null = null;
let _nextRoomEpoch = 0;
let _resetEpochBaseline = 0;
const _roomCallEpoch = new Map<string, number>();
const _roomClearEpoch = new Map<string, number>();
const _seenMembershipEpoch = new Map<string, number>();
const _inFlightIncomingByRoom = new Map<string, InFlightIncomingCall>();

function roomEpochKey(clientId: string, roomId: string): string {
  return `${clientId}:${roomId}`;
}

function getRoomEpoch(clientId: string, roomId: string): number {
  return Math.max(
    _resetEpochBaseline,
    _roomCallEpoch.get(roomEpochKey(clientId, roomId)) ?? 0,
    _roomClearEpoch.get(roomId) ?? 0,
  );
}

function bumpRoomEpoch(clientId: string, roomId: string): number {
  _nextRoomEpoch += 1;
  _roomCallEpoch.set(roomEpochKey(clientId, roomId), _nextRoomEpoch);
  return _nextRoomEpoch;
}

function bumpClearedRoomEpoch(roomId: string): number {
  _nextRoomEpoch += 1;
  _roomClearEpoch.set(roomId, _nextRoomEpoch);
  return _nextRoomEpoch;
}

const _inFlightDirectRefreshByRoom = new Map<string, Promise<void>>();
const _rerunDirectRefreshByRoom = new Map<string, { fromMembershipChange: boolean }>();

function clearRoomEpochState(): void {
  _nextRoomEpoch += 1;
  _resetEpochBaseline = _nextRoomEpoch;
  _roomCallEpoch.clear();
  _roomClearEpoch.clear();
  _seenMembershipEpoch.clear();
  _inFlightIncomingByRoom.clear();
  _inFlightDirectRefreshByRoom.clear();
  _rerunDirectRefreshByRoom.clear();
}

function clearIncomingExpiryTimer(): void {
  if (_incomingExpiryTimer !== null) {
    window.clearTimeout(_incomingExpiryTimer);
    _incomingExpiryTimer = null;
  }
}

function syncIncomingRingtone(call: Pick<RtcCallSession, "clientId" | "roomId"> | null): boolean {
  const nextKey = call ? incomingRingtoneKey(call) : null;
  if (_incomingRingtoneKey === nextKey) return false;
  _incomingRingtoneKey = nextKey;
  if (nextKey) {
    void startIncomingRingtone();
  } else {
    stopCallSounds();
  }
  return true;
}

function surfaceIncomingCallWindow(
  clientId: string,
  roomId: string,
  roomDisplayName: string | null,
  callerDisplayName: string,
  avatarUrl: string | null,
  callerEventId: string | null,
  callIntent: RtcCallIntent | null,
): void {
  const displayName = callerDisplayName.trim() || roomDisplayName?.trim() || "Unknown caller";
  eventBridge.notifyIncomingCall({
    avatarUrl,
    clientId,
    title: `Incoming call from ${displayName}`,
    body: callIntent === "Video" ? "Video call" : "Voice call",
    roomId,
    callerEventId,
  });
}

function isKnownSpace(clientId: string, roomId: string): boolean {
  return useSpaceStore
    .getState()
    .spaces
    .some((space) => space.client_id === clientId && space.space_id === roomId);
}

function findRoom(clientId: string, roomId: string): RoomSummary | null {
  return useRoomStore
    .getState()
    .rooms.find((entry) => entry.client_id === clientId && entry.room_id === roomId) ?? null;
}

async function getRoomForCall(clientId: string, roomId: string): Promise<RoomSummary | null> {
  return findRoom(clientId, roomId) ?? await roomBridge.getRoom(clientId, roomId).catch(() => null);
}

function memberDisplayName(member: MemberInfo | null, userId: string): string {
  return member?.display_name?.trim() || userId;
}

async function resolveCallerPresentation(
  clientId: string,
  roomId: string,
  callerId: string,
  room: RoomSummary | null,
): Promise<{
  callerDisplayName: string;
  callerAvatarUrl: string | null;
  roomDisplayName: string | null;
}> {
  const members = await roomBridge.getRoomMembers(clientId, roomId).catch(() => []);
  const member = members.find((entry) => entry.user_id === callerId) ?? null;
  const profile = await fetchCallPresentationProfile(
    clientId,
    callerId,
    member !== null,
  );
  const callerDisplayName =
    profile?.display_name?.trim() ||
    memberDisplayName(member, callerId);
  const callerAvatarUrl = profile?.avatar_url ?? member?.avatar_url ?? null;

  return {
    callerDisplayName,
    callerAvatarUrl,
    roomDisplayName: room?.display_name ?? null,
  };
}

function setIncomingCall(
  call: Omit<RtcCallSession, "status">,
  lifetimeMs: number | null,
  set: (partial: Partial<RtcCallState>) => void,
): void {
  clearIncomingExpiryTimer();
  const shouldAlert = syncIncomingRingtone(call);
  if (shouldAlert) {
    surfaceIncomingCallWindow(
      call.clientId,
      call.roomId,
      call.roomDisplayName,
      call.callerDisplayName,
      call.callerAvatarUrl,
      call.notificationEventId,
      call.callIntent,
    );
  }
  set({
    call: {
      ...call,
      status: "incoming",
    },
  });

  if (lifetimeMs === null) return;
  const notificationEventId = call.notificationEventId;
  _incomingExpiryTimer = window.setTimeout(() => {
    const active = useRtcCallStore.getState().call;
    if (
      !active ||
      active.roomId !== call.roomId ||
      active.notificationEventId !== notificationEventId
    ) {
      return;
    }
    syncIncomingRingtone(null);
    useRtcCallStore.setState({ call: null });
  }, lifetimeMs);
}

export const useRtcCallStore = create<RtcCallState>((set, get) => ({
  call: null,
  locallyDeclinedNotificationEventIds: new Set(),

  acceptCall: async () => {
    const call = get().call;
    if (!call) return;

    clearIncomingExpiryTimer();
    syncIncomingRingtone(null);

    try {
      if (call.callIntent) {
        await useVoiceStore.getState().joinRoom(call.clientId, call.roomId, {
          callIntent: call.callIntent,
        });
      } else {
        await useVoiceStore.getState().joinRoom(call.clientId, call.roomId);
      }
      useRoomStore.getState().setActiveRoom(call.roomId);
      bumpRoomEpoch(call.clientId, call.roomId);
      set({ call: null });
    } catch (error) {
      syncIncomingRingtone(call);
      throw error;
    }
  },

  rejectCall: async () => {
    const call = get().call;
    if (!call) return;

    if (call.notificationEventId) {
      await voipBridge.sendRtcCallDecline(
        call.clientId,
        call.roomId,
        call.notificationEventId,
      );
      set({
        locallyDeclinedNotificationEventIds: addLocallyDeclinedNotificationId(
          get().locallyDeclinedNotificationEventIds,
          call.notificationEventId,
        ),
      });
    } else {
      suppressMembershipCall(call.clientId, call.roomId, call.callerId);
    }
    clearIncomingExpiryTimer();
    syncIncomingRingtone(null);
    bumpRoomEpoch(call.clientId, call.roomId);
    set({ call: null });
  },

  applyIncoming: (
    clientId,
    roomId,
    notificationEventId,
    callerId,
    lifetimeMs,
    notificationKind = "rtc",
    callIntent = null,
  ) => {
    const voiceState = useVoiceStore.getState().joinState;
    if (isVoiceJoinActive(voiceState)) {
      return;
    }

    const active = get().call;
    if (shouldIgnoreIncomingNotification(active, roomId, notificationEventId, notificationKind)) {
      return;
    }

    const key = roomEpochKey(clientId, roomId);
    const inFlight = _inFlightIncomingByRoom.get(key);
    if (
      inFlight
      && (inFlight.notificationEventId === notificationEventId
        || (inFlight.notificationKind === "rtc" && notificationKind === "legacy"))
    ) {
      return;
    }

    const applyEpoch = bumpRoomEpoch(clientId, roomId);
    _inFlightIncomingByRoom.set(key, {
      clientId,
      roomId,
      notificationEventId,
      notificationKind,
      epoch: applyEpoch,
    });

    void (async () => {
      try {
        const eligibility = await voipBridge
          .getDirectCallEligibility(clientId, roomId)
          .catch(() => null);
        if (getRoomEpoch(clientId, roomId) !== applyEpoch) return;
        if (!eligibility?.eligible) return;
        const directTargetUserId = eligibility.direct_target_user_ids[0] ?? null;
        if (!directTargetUserId || directTargetUserId !== callerId) return;
        clearMembershipCallSuppressionsForRoom(clientId, roomId);

        const latestVoiceState = useVoiceStore.getState().joinState;
        if (isVoiceJoinActive(latestVoiceState)) {
          return;
        }

        const latestActive = get().call;
        if (shouldIgnoreIncomingNotification(latestActive, roomId, notificationEventId, notificationKind)) {
          return;
        }

        const room = await getRoomForCall(clientId, roomId);
        if (getRoomEpoch(clientId, roomId) !== applyEpoch) return;
        const presentation = await resolveCallerPresentation(
          clientId,
          roomId,
          callerId,
          room,
        );
        if (getRoomEpoch(clientId, roomId) !== applyEpoch) return;
        const settledVoiceState = useVoiceStore.getState().joinState;
        if (isVoiceJoinActive(settledVoiceState)) {
          return;
        }
        const settledActive = get().call;
        if (shouldIgnoreIncomingNotification(settledActive, roomId, notificationEventId, notificationKind)) {
          return;
        }
        const boundedLifetimeMs = Math.min(120_000, Math.max(1_000, lifetimeMs || 0));
        const callerMembershipSeen =
          _seenMembershipEpoch.get(key) === applyEpoch
          || (settledActive?.roomId === roomId
            && settledActive.callerId === callerId
            && (settledActive.notificationEventId === null
              || settledActive.callerMembershipSeen === true));
        setIncomingCall(
          {
            clientId,
            roomId,
            notificationEventId,
            notificationKind,
            callIntent,
            callerMembershipSeen,
            callerId,
            callerDisplayName: presentation.callerDisplayName,
            callerAvatarUrl: presentation.callerAvatarUrl,
            roomDisplayName: presentation.roomDisplayName,
            directTargetUserId,
            expiresAt: Date.now() + boundedLifetimeMs,
          },
          boundedLifetimeMs,
          set,
        );
      } finally {
        if (_inFlightIncomingByRoom.get(key)?.epoch === applyEpoch) {
          _inFlightIncomingByRoom.delete(key);
        }
      }
    })();
  },

  applyDeclined: (notificationEventId) => {
    for (const [key, pending] of _inFlightIncomingByRoom.entries()) {
      if (pending.notificationEventId === notificationEventId) {
        bumpRoomEpoch(pending.clientId, pending.roomId);
        _inFlightIncomingByRoom.delete(key);
      }
    }
    const call = get().call;
    if (!call || call.notificationEventId !== notificationEventId) return;
    bumpRoomEpoch(call.clientId, call.roomId);
    clearIncomingExpiryTimer();
    syncIncomingRingtone(null);
    set({ call: null });
  },

  refreshDirectRoomCall: async (clientId, roomId, options) => {
    const key = roomEpochKey(clientId, roomId);
    const existingRefresh = _inFlightDirectRefreshByRoom.get(key);
    if (existingRefresh) {
      const existingRerun = _rerunDirectRefreshByRoom.get(key);
      _rerunDirectRefreshByRoom.set(key, {
        fromMembershipChange:
          (existingRerun?.fromMembershipChange ?? false)
          || options?.fromMembershipChange === true,
      });
      await existingRefresh;
      return;
    }

    const runSingleRefresh = async (
      runOptions?: { fromMembershipChange?: boolean },
    ): Promise<void> => {
      const voiceState = useVoiceStore.getState().joinState;
      if (isVoiceJoinActive(voiceState)) {
        return;
      }

      const recentlyLeft = wasRoomRecentlyLeft(roomId);
      const hasActiveOrPendingRoomCall =
        get().call?.roomId === roomId || _inFlightIncomingByRoom.has(key);

      // Suppress starting a new membership-driven ring while our own leave is
      // still propagating, but still allow dismissing an active or pending call
      // if the peer immediately redialed via m.rtc.notification and then cancelled.
      if (recentlyLeft && !hasActiveOrPendingRoomCall) {
        return;
      }

      if (isKnownSpace(clientId, roomId)) {
        return;
      }

      const refreshEpoch = getRoomEpoch(clientId, roomId);
      const eligibility = await voipBridge
        .getDirectCallEligibility(clientId, roomId)
        .catch(() => null);
      if (!eligibility?.eligible) {
        return;
      }
      const directTargetUserId = eligibility.direct_target_user_ids[0] ?? null;
      if (!directTargetUserId) return;
      const room = await getRoomForCall(clientId, roomId);

      const participants = await roomBridge
        .getRoomVoiceParticipants(clientId, roomId)
        .catch(() => []);
      const callerId = participants.find(
        (participant) => participant.user_id === directTargetUserId,
      )?.user_id ?? null;

      const isEpochCurrent = getRoomEpoch(clientId, roomId) === refreshEpoch;
      const active = get().call;
      if (!callerId) {
        clearMembershipCallSuppressionsForRoom(clientId, roomId);
        if (!isEpochCurrent) {
          return;
        }
        const inFlightMatchesEpoch = _inFlightIncomingByRoom.get(key)?.epoch === refreshEpoch;
        const membershipWasObserved = _seenMembershipEpoch.get(key) === refreshEpoch;
        if (
          inFlightMatchesEpoch
          && (runOptions?.fromMembershipChange === true || membershipWasObserved)
        ) {
          bumpRoomEpoch(clientId, roomId);
          _inFlightIncomingByRoom.delete(key);
        } else if (runOptions?.fromMembershipChange === true) {
          // Invalidate any concurrent standalone membership-discovery refresh.
          bumpRoomEpoch(clientId, roomId);
        }
        const shouldDismissActive =
          active?.roomId === roomId
          && (active.notificationEventId === null
            || active.callerMembershipSeen === true
            || runOptions?.fromMembershipChange === true);
        if (shouldDismissActive) {
          bumpRoomEpoch(clientId, roomId);
          clearIncomingExpiryTimer();
          syncIncomingRingtone(null);
          set({ call: null });
        }
        return;
      }
      if (_inFlightIncomingByRoom.has(key)) {
        if (isEpochCurrent && _inFlightIncomingByRoom.get(key)?.epoch === refreshEpoch) {
          _seenMembershipEpoch.set(key, refreshEpoch);
        }
        return;
      }
      if (isMembershipCallSuppressed(clientId, roomId, callerId)) {
        return;
      }

      if (active) {
        if (active.roomId !== roomId) return;
        if (active.notificationEventId !== null) {
          if (!active.callerMembershipSeen && callerId === active.callerId) {
            set({
              call: {
                ...active,
                callerMembershipSeen: true,
              },
            });
          }
          return;
        }
        set({
          call: {
            ...active,
            callerId,
            callerMembershipSeen: true,
            directTargetUserId,
          },
        });
        return;
      }

      if (recentlyLeft || wasRoomRecentlyLeft(roomId) || !isEpochCurrent) {
        return;
      }

      const presentation = await resolveCallerPresentation(
        clientId,
        roomId,
        callerId,
        room,
      );
      const settledVoiceState = useVoiceStore.getState().joinState;
      if (
        isVoiceJoinActive(settledVoiceState)
        || get().call
        || _inFlightIncomingByRoom.has(key)
        || wasRoomRecentlyLeft(roomId)
        || getRoomEpoch(clientId, roomId) !== refreshEpoch
      ) {
        return;
      }
      setIncomingCall(
        {
          clientId,
          roomId,
          notificationEventId: null,
          notificationKind: null,
          callIntent: null,
          callerMembershipSeen: true,
          callerId,
          callerDisplayName: presentation.callerDisplayName,
          callerAvatarUrl: presentation.callerAvatarUrl,
          roomDisplayName: presentation.roomDisplayName,
          directTargetUserId,
          expiresAt: null,
        },
        null,
        set,
      );
    };

    let runner: Promise<void> | undefined;
    runner = (async () => {
      let nextOptions: { fromMembershipChange?: boolean } | undefined = options;
      try {
        while (true) {
          await runSingleRefresh(nextOptions);
          if (_inFlightDirectRefreshByRoom.get(key) !== runner) break;
          const pendingRerun = _rerunDirectRefreshByRoom.get(key);
          if (!pendingRerun) break;
          _rerunDirectRefreshByRoom.delete(key);
          nextOptions = pendingRerun.fromMembershipChange
            ? { fromMembershipChange: true }
            : undefined;
        }
      } finally {
        if (_inFlightDirectRefreshByRoom.get(key) === runner) {
          _inFlightDirectRefreshByRoom.delete(key);
          _rerunDirectRefreshByRoom.delete(key);
        }
      }
    })();

    _inFlightDirectRefreshByRoom.set(key, runner);
    await runner;
  },

  clearRoomCall: (roomId) => {
    bumpClearedRoomEpoch(roomId);
    for (const [key, pending] of _inFlightIncomingByRoom.entries()) {
      if (pending.roomId === roomId) {
        _inFlightIncomingByRoom.delete(key);
      }
    }
    const call = get().call;
    if (!call || call.roomId !== roomId) return;
    clearIncomingExpiryTimer();
    syncIncomingRingtone(null);
    set({ call: null });
  },

  reset: () => {
    clearIncomingExpiryTimer();
    syncIncomingRingtone(null);
    resetMembershipCallSuppressions();
    clearRoomEpochState();
    set({ call: null, locallyDeclinedNotificationEventIds: new Set() });
  },
}));

registerActiveWorkspaceResetter("rtc-call", () => {
  useRtcCallStore.getState().reset();
});

export function __resetRtcCallStoreForTests(): void {
  clearIncomingExpiryTimer();
  syncIncomingRingtone(null);
  resetMembershipCallSuppressions();
  clearRoomEpochState();
  useRtcCallStore.setState({
    call: null,
    locallyDeclinedNotificationEventIds: new Set(),
  });
}
