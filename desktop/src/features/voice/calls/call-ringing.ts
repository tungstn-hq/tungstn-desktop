import * as roomBridge from "@/core/bridge/rooms";
import * as voipBridge from "@/core/bridge/voip";
import type { MemberInfo, RoomSummary, RtcCallIntent } from "@/core/types";
import type { UserProfile } from "@/generated/bindings";
import { profileCache } from "@/features/profile";
import { useRoomStore } from "@/stores/room-store";
import {
  startOutgoingDialTone,
  stopOutgoingDialTone,
} from "./call-sounds";
import type { OutgoingCallRing } from "../model/voice-types";
import { logVoiceDebug } from "../model/voice-debug";

export const RTC_CALL_NOTIFICATION_LIFETIME_MS = 30_000;

export type OutgoingCallPublisher = (
  outgoingCall: OutgoingCallRing | null,
) => void;

let outgoingRing:
  | (OutgoingCallRing & {
      expiryTimer: ReturnType<typeof globalThis.setTimeout> | null;
    })
  | null = null;

function publishOutgoingCallState(publish: OutgoingCallPublisher): void {
  if (!outgoingRing) {
    publish(null);
    return;
  }
  const { expiryTimer: _expiryTimer, ...outgoingCall } = outgoingRing;
  publish(outgoingCall);
}

export function clearOutgoingRing(publish: OutgoingCallPublisher): void {
  if (!outgoingRing) {
    stopOutgoingDialTone();
    publish(null);
    return;
  }
  if (outgoingRing.expiryTimer !== null) {
    globalThis.clearTimeout(outgoingRing.expiryTimer);
  }
  outgoingRing = null;
  publishOutgoingCallState(publish);
  stopOutgoingDialTone();
}

export function trackOutgoingRing(
  outgoingCall: Omit<OutgoingCallRing, "expiresAt">,
  lifetimeMs: number,
  publish: OutgoingCallPublisher,
): void {
  clearOutgoingRing(publish);
  const expiresAt = Date.now() + Math.max(0, lifetimeMs);
  const expiryTimer = globalThis.setTimeout(() => {
    if (outgoingRing?.notificationEventId !== outgoingCall.notificationEventId) {
      return;
    }
    clearOutgoingRing(publish);
  }, Math.max(0, lifetimeMs));
  outgoingRing = { ...outgoingCall, expiresAt, expiryTimer };
  publishOutgoingCallState(publish);
  void startOutgoingDialTone();
}

export function clearOutgoingRingForRoom(
  roomId: string,
  publish: OutgoingCallPublisher,
): void {
  if (outgoingRing?.roomId !== roomId) return;
  clearOutgoingRing(publish);
}

export function clearOutgoingRingForDecline(
  notificationEventId: string,
  publish: OutgoingCallPublisher,
): void {
  if (outgoingRing?.notificationEventId !== notificationEventId) return;
  clearOutgoingRing(publish);
}

export function currentOutgoingRingForRoom(
  roomId: string,
): OutgoingCallRing | null {
  if (outgoingRing?.roomId !== roomId) return null;
  const { expiryTimer: _expiryTimer, ...outgoingCall } = outgoingRing;
  return outgoingCall;
}

interface MaybeStartOutgoingDirectCallRingOptions {
  clientId: string;
  roomId: string;
  callMemberEventId: string;
  callIntent?: RtcCallIntent;
  existingParticipantCount: number;
  hasRemoteParticipants: () => boolean;
  isActiveSession: () => boolean;
  publish: OutgoingCallPublisher;
}

export async function maybeStartOutgoingDirectCallRing({
  clientId,
  roomId,
  callMemberEventId,
  callIntent = "Audio",
  existingParticipantCount,
  hasRemoteParticipants,
  isActiveSession,
  publish,
}: MaybeStartOutgoingDirectCallRingOptions): Promise<void> {
  if (existingParticipantCount > 0 || hasRemoteParticipants()) return;

  const eligibility = await getDirectCallEligibilityForRinging(clientId, roomId);
  const directTargetUserId = eligibility?.directTargetUserId;
  if (!directTargetUserId) {
    logVoiceDebug("[voice] rtc:notify:skipped", {
      clientId,
      roomId,
      reason: "not_eligible_for_direct_call_ringing",
    });
    return;
  }

  const presentationPromise = resolveOutgoingCallPresentation(
    clientId,
    roomId,
    directTargetUserId,
  );
  void voipBridge
    .sendRtcCallNotification(
      clientId,
      roomId,
      directTargetUserId,
      callIntent,
      callMemberEventId,
      RTC_CALL_NOTIFICATION_LIFETIME_MS,
    )
    .then(async (notificationEventId) => {
      if (!isActiveSession()) {
        return;
      }
      if (hasRemoteParticipants()) {
        return;
      }
      const presentation = await presentationPromise;
      trackOutgoingRing(
        {
          clientId,
          roomId,
          notificationEventId,
          directTargetUserId,
          targetDisplayName: presentation.targetDisplayName,
          targetAvatarUrl: presentation.targetAvatarUrl,
          roomDisplayName: presentation.roomDisplayName,
        },
        RTC_CALL_NOTIFICATION_LIFETIME_MS,
        publish,
      );
    })
    .catch((error) => {
      console.warn("[voice] rtc:notify:failure", {
        roomId,
        error: error instanceof Error ? error.message : String(error),
      });
      clearOutgoingRingForRoom(roomId, publish);
    });
}

export async function getDirectCallEligibilityForRinging(
  clientId: string,
  roomId: string,
): Promise<{ directTargetUserId: string } | null> {
  const eligibility = await voipBridge
    .getDirectCallEligibility(clientId, roomId)
    .catch((error) => {
      console.warn("[voice] direct-call-eligibility:failure", {
        clientId,
        roomId,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    });
  if (!eligibility?.eligible) {
    if (eligibility?.is_direct) {
      logVoiceDebug("[voice] direct-call-eligibility:ineligible", {
        clientId,
        roomId,
        reason: eligibility.ineligible_reason,
        directTargetUserIds: eligibility.direct_target_user_ids,
        joinedMemberUserIds: eligibility.joined_member_user_ids,
      });
    }
    return null;
  }
  const directTargetUserId = eligibility.direct_target_user_ids[0];
  return directTargetUserId ? { directTargetUserId } : null;
}

function findRoomSummary(clientId: string, roomId: string): RoomSummary | null {
  return (
    useRoomStore
      .getState()
      .rooms.find(
        (room) => room.client_id === clientId && room.room_id === roomId,
      ) ?? null
  );
}

async function getRoomSummary(
  clientId: string,
  roomId: string,
): Promise<RoomSummary | null> {
  return (
    findRoomSummary(clientId, roomId) ??
    (await roomBridge.getRoom(clientId, roomId).catch(() => null))
  );
}

function memberDisplayName(member: MemberInfo | null, userId: string): string {
  return member?.display_name?.trim() || userId;
}

const CALL_PROFILE_LOOKUP_TIMEOUT_MS = 1_500;

export async function fetchCallPresentationProfile(
  clientId: string,
  userId: string,
  hasLocalMemberInfo: boolean,
): Promise<UserProfile | null> {
  const profilePromise = profileCache
    .request(clientId, userId, { explicit: true })
    .catch(() => null);

  if (!hasLocalMemberInfo) {
    return profilePromise;
  }

  let timeoutId: ReturnType<typeof globalThis.setTimeout> | null = null;
  const timeoutPromise = new Promise<null>((resolve) => {
    timeoutId = globalThis.setTimeout(() => {
      timeoutId = null;
      resolve(null);
    }, CALL_PROFILE_LOOKUP_TIMEOUT_MS);
  });

  try {
    return await Promise.race([profilePromise, timeoutPromise]);
  } finally {
    if (timeoutId !== null) {
      globalThis.clearTimeout(timeoutId);
      timeoutId = null;
    }
  }
}

export async function resolveOutgoingCallPresentation(
  clientId: string,
  roomId: string,
  directTargetUserId: string,
): Promise<{
  targetDisplayName: string;
  targetAvatarUrl: string | null;
  roomDisplayName: string | null;
}> {
  const room = await getRoomSummary(clientId, roomId);
  const members = await roomBridge.getRoomMembers(clientId, roomId).catch(() => []);
  const member =
    members.find((entry) => entry.user_id === directTargetUserId) ?? null;
  const profile = await fetchCallPresentationProfile(
    clientId,
    directTargetUserId,
    member !== null,
  );

  return {
    targetDisplayName:
      profile?.display_name?.trim() ||
      memberDisplayName(member, directTargetUserId),
    targetAvatarUrl: profile?.avatar_url ?? member?.avatar_url ?? null,
    roomDisplayName: room?.display_name ?? null,
  };
}

export function __resetCallRingingForTests(
  publish: OutgoingCallPublisher = () => undefined,
): void {
  clearOutgoingRing(publish);
}
