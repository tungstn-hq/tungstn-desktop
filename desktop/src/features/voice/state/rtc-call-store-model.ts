import type { RtcCallIntent } from "@/core/types";

export type RtcCallNotificationKind = "rtc" | "legacy";

export interface RtcCallSession {
  clientId: string;
  roomId: string;
  notificationEventId: string | null;
  notificationKind: RtcCallNotificationKind | null;
  callIntent: RtcCallIntent | null;
  /** True once the caller's active MatrixRTC membership has been observed for this call. */
  callerMembershipSeen?: boolean;
  callerId: string;
  callerDisplayName: string;
  callerAvatarUrl: string | null;
  roomDisplayName: string | null;
  directTargetUserId: string | null;
  expiresAt: number | null;
  status: "incoming";
}

interface VoiceJoinStatus {
  status: string;
}

export const LOCAL_DECLINED_NOTIFICATION_LIMIT = 128;

export function isVoiceJoinActive(joinState: VoiceJoinStatus): boolean {
  return joinState.status === "loading" || joinState.status === "success";
}

export function isSameIncomingNotification(
  call: Pick<RtcCallSession, "roomId" | "notificationEventId"> | null,
  roomId: string,
  notificationEventId: string,
): boolean {
  return call?.roomId === roomId && call.notificationEventId === notificationEventId;
}

export function shouldIgnoreIncomingNotification(
  call: Pick<RtcCallSession, "roomId" | "notificationEventId" | "notificationKind"> | null,
  roomId: string,
  notificationEventId: string,
  notificationKind: RtcCallNotificationKind,
): boolean {
  if (!call || call.roomId !== roomId) return false;
  if (call.notificationEventId === notificationEventId) return true;
  return call.notificationKind === "rtc" && notificationKind === "legacy";
}

export function incomingRingtoneKey(
  call: Pick<RtcCallSession, "clientId" | "roomId">,
): string {
  return `${call.clientId}:${call.roomId}`;
}

export function addLocallyDeclinedNotificationId(
  current: ReadonlySet<string>,
  notificationEventId: string,
  limit = LOCAL_DECLINED_NOTIFICATION_LIMIT,
): ReadonlySet<string> {
  const next = new Set(current);
  next.add(notificationEventId);
  while (next.size > limit) {
    const oldest = next.values().next().value;
    if (oldest === undefined) break;
    next.delete(oldest);
  }
  return next;
}
