import type { VoipMediaSessionSnapshot } from "@/core/types";
import {
  resolveCanonicalMatrixUserId,
  type ParticipantUserIdMap,
} from "@/shared/matrix-participant-identity";

export const VOICE_REMOTE_JOIN_GRACE_MS = 1_500;

export function isResolvedRemoteIdentity(
  identity: string,
  userIds: ParticipantUserIdMap,
): boolean {
  return (
    (identity.startsWith("@") && identity.includes(":"))
    || Object.hasOwn(userIds, identity)
  );
}

export function collectRemoteParticipantIdentityKeys(
  snapshot: VoipMediaSessionSnapshot,
  primaryUserIds: ParticipantUserIdMap,
  secondaryUserIds?: ParticipantUserIdMap,
): Set<string> {
  const keys = new Set<string>();
  for (const participant of snapshot.participants) {
    if (participant.local) continue;
    keys.add(participant.identity);
    keys.add(resolveCanonicalMatrixUserId(participant.identity, primaryUserIds));
    if (secondaryUserIds) {
      keys.add(resolveCanonicalMatrixUserId(participant.identity, secondaryUserIds));
    }
  }
  return keys;
}

export function hasNewResolvedRemoteParticipantFromKeys(
  snapshot: VoipMediaSessionSnapshot,
  previousKeys: ReadonlySet<string>,
  userIds: ParticipantUserIdMap,
): boolean {
  for (const participant of snapshot.participants) {
    if (participant.local) continue;
    const raw = participant.identity;
    if (!isResolvedRemoteIdentity(raw, userIds)) continue;
    const canonical = resolveCanonicalMatrixUserId(raw, userIds);
    if (!previousKeys.has(raw) && !previousKeys.has(canonical)) {
      return true;
    }
  }
  return false;
}

export function collectNewUnresolvedRemoteIdentities(
  previous: VoipMediaSessionSnapshot,
  next: VoipMediaSessionSnapshot,
  previousUserIds: ParticipantUserIdMap,
  nextUserIds: ParticipantUserIdMap,
): string[] {
  const previousKeys = collectRemoteParticipantIdentityKeys(
    previous,
    previousUserIds,
    nextUserIds,
  );
  const newlyUnresolved: string[] = [];
  for (const participant of next.participants) {
    if (participant.local) continue;
    const raw = participant.identity;
    if (isResolvedRemoteIdentity(raw, nextUserIds)) continue;
    if (!previousKeys.has(raw)) {
      newlyUnresolved.push(raw);
    }
  }
  return newlyUnresolved;
}

export function isResolvedRemoteIdentityNewAgainstKeys(
  rawIdentity: string,
  previousKeys: ReadonlySet<string>,
  userIds: ParticipantUserIdMap,
): boolean {
  if (!isResolvedRemoteIdentity(rawIdentity, userIds)) return false;
  const canonical = resolveCanonicalMatrixUserId(rawIdentity, userIds);
  return !previousKeys.has(rawIdentity) && !previousKeys.has(canonical);
}

export function hasNewRemoteParticipant(
  previous: VoipMediaSessionSnapshot,
  next: VoipMediaSessionSnapshot,
  previousUserIds: ParticipantUserIdMap,
  nextUserIds: ParticipantUserIdMap,
): boolean {
  const previousKeys = collectRemoteParticipantIdentityKeys(
    previous,
    previousUserIds,
    nextUserIds,
  );
  return hasNewResolvedRemoteParticipantFromKeys(next, previousKeys, nextUserIds);
}

export function isWithinRemoteJoinGraceWindow(
  joinedAtMs: number | undefined,
  wasOutgoingRinging: boolean,
  nowMs: number = Date.now(),
): boolean {
  return (
    !wasOutgoingRinging
    && joinedAtMs !== undefined
    && nowMs - joinedAtMs < VOICE_REMOTE_JOIN_GRACE_MS
  );
}

export interface RemoteJoinCueDecisionInput {
  previous: VoipMediaSessionSnapshot;
  next: VoipMediaSessionSnapshot;
  previousUserIds: ParticipantUserIdMap;
  nextUserIds: ParticipantUserIdMap;
  isBufferedReplay: boolean;
  wasOutgoingRinging: boolean;
  sessionIsDeafened: boolean;
  joinedAtMs?: number;
  nowMs?: number;
}

export function shouldPlayRemoteParticipantJoinCue(
  input: RemoteJoinCueDecisionInput,
): boolean {
  if (input.isBufferedReplay) return false;
  if (input.previous.session_id !== input.next.session_id) return false;
  if (input.previous.lifecycle === "reconnecting" && input.next.lifecycle === "joined") {
    return false;
  }
  if (input.next.audio.deafened || input.sessionIsDeafened) {
    return false;
  }
  if (
    !hasNewRemoteParticipant(
      input.previous,
      input.next,
      input.previousUserIds,
      input.nextUserIds,
    )
  ) {
    return false;
  }
  if (
    isWithinRemoteJoinGraceWindow(
      input.joinedAtMs,
      input.wasOutgoingRinging,
      input.nowMs,
    )
  ) {
    return false;
  }
  return true;
}
