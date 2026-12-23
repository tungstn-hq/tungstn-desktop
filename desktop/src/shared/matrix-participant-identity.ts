import type { VoipRoomParticipant } from "@/core/types";

export type ParticipantUserIdMap = Record<string, string>;

export interface CanonicalVoiceParticipant {
  userId: string;
  identities: string[];
}

export function matchesMatrixUserIdentity(
  participantIdentity: string,
  userId: string,
): boolean {
  return (
    participantIdentity === userId
    || participantIdentity.startsWith(`${userId}:`)
  );
}

export function createParticipantUserIdMap(
  participantIdentities: Iterable<string>,
  memberships: readonly VoipRoomParticipant[],
): ParticipantUserIdMap {
  const userIdByIdentity = new Map<string, string>();
  for (const membership of memberships) {
    for (const identity of membership.participant_identity_hints) {
      userIdByIdentity.set(identity, membership.user_id);
    }
  }

  const result: ParticipantUserIdMap = {};
  for (const identity of participantIdentities) {
    const userId = userIdByIdentity.get(identity);
    if (userId) result[identity] = userId;
  }
  return result;
}

export function resolveParticipantUserId(
  participantIdentity: string,
  participantUserIds: ParticipantUserIdMap,
): string {
  return participantUserIds[participantIdentity] ?? participantIdentity;
}

function stripDeviceSuffixFromMatrixIdentity(identity: string): string {
  if (!identity.startsWith("@")) return identity;
  const localEnd = identity.indexOf(":");
  if (localEnd <= 1) return identity;
  const prefix = identity.slice(0, localEnd + 1);
  const rest = identity.slice(localEnd + 1);
  if (rest.startsWith("[")) {
    const bracketEnd = rest.indexOf("]");
    if (bracketEnd === -1) return identity;
    const host = rest.slice(0, bracketEnd + 1);
    const afterBracket = rest.slice(bracketEnd + 1);
    if (!afterBracket.startsWith(":")) return identity;
    const segments = afterBracket.slice(1).split(":");
    if (segments.length >= 2 && /^\d+$/.test(segments[0] ?? "")) {
      return `${prefix}${host}:${segments[0]}`;
    }
    if (segments.length === 1 && !/^\d+$/.test(segments[0] ?? "")) {
      return `${prefix}${host}`;
    }
    return identity;
  }
  const segments = rest.split(":");
  if (segments.length === 2) {
    return /^\d+$/.test(segments[1] ?? "")
      ? identity
      : `${prefix}${segments[0]}`;
  }
  if (segments.length >= 3) {
    return /^\d+$/.test(segments[1] ?? "")
      ? `${prefix}${segments[0]}:${segments[1]}`
      : `${prefix}${segments[0]}`;
  }
  return identity;
}

export function resolveCanonicalMatrixUserId(
  participantIdentity: string,
  participantUserIds: ParticipantUserIdMap,
  knownUserIds: Iterable<string> = [],
): string {
  const resolved = resolveParticipantUserId(
    participantIdentity,
    participantUserIds,
  );
  for (const userId of knownUserIds) {
    if (matchesMatrixUserIdentity(resolved, userId)) {
      return userId;
    }
  }
  for (const mappedUserId of Object.values(participantUserIds)) {
    if (matchesMatrixUserIdentity(resolved, mappedUserId)) {
      return mappedUserId;
    }
  }
  return stripDeviceSuffixFromMatrixIdentity(resolved);
}

function isMatrixParticipantIdentity(participantIdentity: string): boolean {
  return participantIdentity.startsWith("@") && participantIdentity.includes(":");
}

/**
 * Keep LiveKit's transport-level participants out of the Matrix participant
 * roster until their identity can be resolved through MatrixRTC membership.
 */
export function selectResolvedParticipantIdentities(
  participantIdentities: readonly string[],
  participantUserIds: ParticipantUserIdMap,
): string[] {
  return participantIdentities.filter(
    (identity) =>
      isMatrixParticipantIdentity(identity) ||
      Object.hasOwn(participantUserIds, identity),
  );
}

/**
 * Shared canonical voice participant grouping used by both the room-list
 * sidebar and the active voice room view so both surfaces always project the
 * exact same participant roster.
 */
export function groupVoiceParticipantsByUser(
  participantIdentities: readonly string[],
  participantUserIds: ParticipantUserIdMap,
  knownUserIds: Iterable<string> = [],
): CanonicalVoiceParticipant[] {
  const known = Array.from(knownUserIds);
  const identitiesByUserId = new Map<string, string[]>();
  for (const identity of participantIdentities) {
    const userId = resolveCanonicalMatrixUserId(
      identity,
      participantUserIds,
      known,
    );
    const existing = identitiesByUserId.get(userId);
    if (existing) {
      if (!existing.includes(identity)) existing.push(identity);
    } else {
      identitiesByUserId.set(userId, [identity]);
    }
  }
  return Array.from(identitiesByUserId, ([userId, identities]) => ({
    userId,
    identities,
  }));
}
