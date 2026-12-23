import {
  resolveCanonicalMatrixUserId,
  type ParticipantUserIdMap,
} from "@/shared/matrix-participant-identity";
import type {
  VoiceSession,
  VoiceVideoPublication,
  VoiceVideoTrackSource,
} from "./voice-types";

export interface LocalVoiceAudioState {
  isMuted: boolean;
  isDeafened: boolean;
}

export type VoiceParticipantLiveMediaKind = "screen_share" | "camera" | "both";

export interface VoiceParticipantStatus {
  isMuted: boolean;
  isDeafened: boolean;
  isLive: boolean;
  liveMediaKind: VoiceParticipantLiveMediaKind | null;
  primaryVideoPublication: VoiceVideoPublication | null;
  hasCaptureAudio: boolean;
  captureAudioSourceKind: VoiceParticipantLiveMediaKind | null;
}

export type VoiceParticipantStatusSession = Pick<
  VoiceSession,
  | "participantUserIds"
  | "participantMuteStates"
  | "videoPublications"
  | "isMuted"
  | "isDeafened"
  | "isCameraSharing"
  | "isScreenSharing"
> & {
  audioPublications?: VoiceSession["audioPublications"];
  audioTracks?: VoiceSession["audioTracks"];
  localParticipantIdentity?: string | null;
  nativeMedia?: VoiceSession["nativeMedia"];
};

export function isCaptureAudioSource(source: string): boolean {
  return source === "screen_share_audio" || source === "camera";
}

export interface PendingLocalVoiceAudioState {
  manualMuted?: boolean;
  isDeafened?: boolean;
}

export function resolveLocalVoiceAudioState(
  session: Pick<VoiceSession, "isMuted" | "isDeafened"> | null | undefined,
  pending?: PendingLocalVoiceAudioState,
): LocalVoiceAudioState {
  if (session) {
    const isDeafened = session.isDeafened;
    return {
      isMuted: session.isMuted || isDeafened,
      isDeafened,
    };
  }
  const isDeafened = Boolean(pending?.isDeafened);
  return {
    isMuted: Boolean(pending?.manualMuted) || isDeafened,
    isDeafened,
  };
}

export function resolveSessionLocalParticipantIdentity(
  session: Pick<VoiceSession, "nativeMedia"> | null | undefined,
): string | null {
  return (
    session?.nativeMedia?.participants?.find((participant) => participant.local)
      ?.identity ?? null
  );
}

function resolveParticipantLocalIdentity(
  identities: readonly string[],
  session: VoiceParticipantStatusSession,
  localDeviceId?: string | null,
): string | null {
  const sessionLocalIdentity =
    session.localParticipantIdentity ?? resolveSessionLocalParticipantIdentity(session);
  if (sessionLocalIdentity) {
    return sessionLocalIdentity;
  }
  if (localDeviceId) {
    const suffix = `:${localDeviceId}`;
    const matched = identities.find((identity) => identity.endsWith(suffix));
    if (matched) return matched;
  }
  if (identities.length === 1) {
    return identities[0] ?? null;
  }
  return null;
}

function isStaleLocalPublication(
  publication: VoiceVideoPublication,
  localIdentity: string | null,
  session: VoiceParticipantStatusSession,
): boolean {
  if (!localIdentity || publication.participantIdentity !== localIdentity) {
    return false;
  }
  if (publication.source === "screen_share") {
    return !session.isScreenSharing;
  }
  if (publication.source === "camera") {
    return !session.isCameraSharing;
  }
  return false;
}

export function selectCanonicalParticipantVideoPublications({
  userId,
  identities,
  isSelf,
  publications,
  participantUserIds,
  knownUserIds,
  session,
  localDeviceId,
}: {
  userId: string;
  identities: readonly string[];
  isSelf: boolean;
  publications: readonly VoiceVideoPublication[];
  participantUserIds: ParticipantUserIdMap;
  knownUserIds: readonly string[];
  session?: VoiceParticipantStatusSession | null;
  localDeviceId?: string | null;
}): VoiceVideoPublication[] {
  const localIdentity =
    isSelf && session
      ? resolveParticipantLocalIdentity(identities, session, localDeviceId)
      : null;

  return publications.filter((publication) => {
    const belongsToParticipant =
      identities.includes(publication.participantIdentity)
      || resolveCanonicalMatrixUserId(
        publication.participantIdentity,
        participantUserIds,
        knownUserIds,
      ) === userId;
    if (!belongsToParticipant) return false;
    if (session && isStaleLocalPublication(publication, localIdentity, session)) {
      return false;
    }
    return true;
  });
}

export function selectCanonicalParticipantVideoPublication(
  publications: readonly VoiceVideoPublication[],
): VoiceVideoPublication | null {
  return (
    publications.find((publication) => publication.source === "screen_share")
    ?? publications.find((publication) => publication.source === "camera")
    ?? null
  );
}

function resolveLiveMediaKind(
  hasScreenShare: boolean,
  hasCamera: boolean,
): VoiceParticipantLiveMediaKind | null {
  if (hasScreenShare && hasCamera) return "both";
  if (hasScreenShare) return "screen_share";
  if (hasCamera) return "camera";
  return null;
}

export function liveMediaKindToSource(
  kind: VoiceParticipantLiveMediaKind | null | undefined,
): VoiceVideoTrackSource | null {
  if (kind === "screen_share" || kind === "both") return "screen_share" as VoiceVideoTrackSource;
  if (kind === "camera") return "camera" as VoiceVideoTrackSource;
  return null;
}

function deriveMutedState({
  identities,
  isSelf,
  localAudio,
  session,
  localDeviceId,
}: {
  identities: readonly string[];
  isSelf: boolean;
  localAudio: LocalVoiceAudioState;
  session: VoiceParticipantStatusSession;
  localDeviceId?: string | null;
}): boolean {
  if (isSelf) {
    if (localAudio.isDeafened) return true;
    const localIdentity = resolveParticipantLocalIdentity(
      identities,
      session,
      localDeviceId,
    );
    if (localIdentity) {
      const states: Array<boolean | undefined> = identities.map((identity) =>
        identity === localIdentity
          ? localAudio.isMuted
          : session.participantMuteStates[identity],
      );
      if (!identities.includes(localIdentity)) {
        states.push(localAudio.isMuted);
      }
      const hasAnyUnmutedIdentity = states.some((muted) => muted === false);
      const allIdentitiesKnownMuted =
        states.length > 0 && states.every((muted) => muted === true);
      return !hasAnyUnmutedIdentity && allIdentitiesKnownMuted;
    }

    if (!localAudio.isMuted) return false;
    const hasAnyOtherUnmutedIdentity = identities.some(
      (identity) => session.participantMuteStates[identity] === false,
    );
    return !hasAnyOtherUnmutedIdentity;
  }

  const hasAnyUnmutedIdentity = identities.some(
    (identity) => session.participantMuteStates[identity] === false,
  );
  const allIdentitiesKnownMuted =
    identities.length > 0
    && identities.every((identity) => session.participantMuteStates[identity] === true);
  return !hasAnyUnmutedIdentity && allIdentitiesKnownMuted;
}

export function resolveParticipantCaptureAudioSourceKind({
  userId,
  identities,
  isSelf,
  session,
  knownUserIds = [],
  localDeviceId = null,
}: {
  userId: string;
  identities: readonly string[];
  isSelf: boolean;
  session: VoiceParticipantStatusSession | null | undefined;
  knownUserIds?: readonly string[];
  localDeviceId?: string | null;
}): VoiceParticipantLiveMediaKind | null {
  if (!session) return null;
  const localIdentity = isSelf
    ? resolveParticipantLocalIdentity(identities, session, localDeviceId)
    : null;
  const matchesIdentity = (participantIdentity: string) =>
    identities.includes(participantIdentity)
    || resolveCanonicalMatrixUserId(
      participantIdentity,
      session.participantUserIds,
      knownUserIds,
    ) === userId;
  const isStaleLocalCaptureAudio = (participantIdentity: string, source: string) => {
    if (!localIdentity || participantIdentity !== localIdentity) return false;
    if (source === "screen_share_audio") return !session.isScreenSharing;
    if (source === "camera") return !session.isCameraSharing;
    return false;
  };

  let hasScreenShareAudio = false;
  let hasCameraAudio = false;
  const recordSource = (participantIdentity: string, source: string) => {
    if (!isCaptureAudioSource(source)) return;
    if (!matchesIdentity(participantIdentity)) return;
    if (isStaleLocalCaptureAudio(participantIdentity, source)) return;
    if (source === "screen_share_audio") hasScreenShareAudio = true;
    if (source === "camera") hasCameraAudio = true;
  };

  if (session.audioPublications !== undefined) {
    for (const publication of session.audioPublications) {
      recordSource(publication.participantIdentity, publication.source);
    }
  } else if (session.nativeMedia) {
    for (const participant of session.nativeMedia.participants) {
      for (const publication of participant.publications) {
        if (publication.kind !== "audio" || publication.muted) continue;
        recordSource(participant.identity, publication.source);
      }
    }
  } else if (session.audioTracks) {
    for (const track of session.audioTracks) {
      recordSource(track.participantIdentity, track.source);
    }
  }

  return resolveLiveMediaKind(hasScreenShareAudio, hasCameraAudio);
}

export function hasParticipantCaptureAudio(
  params: Parameters<typeof resolveParticipantCaptureAudioSourceKind>[0],
): boolean {
  return resolveParticipantCaptureAudioSourceKind(params) !== null;
}

export function deriveVoiceParticipantStatus({
  userId,
  identities,
  isSelf,
  hasLiveAudioContext,
  connectionState,
  session,
  pendingLocalAudio,
  knownUserIds = [],
  localDeviceId = null,
}: {
  userId: string;
  identities: readonly string[];
  isSelf: boolean;
  hasLiveAudioContext: boolean;
  connectionState?: "preview" | "connecting" | "connected";
  session: VoiceParticipantStatusSession | null;
  pendingLocalAudio?: PendingLocalVoiceAudioState;
  knownUserIds?: readonly string[];
  localDeviceId?: string | null;
}): VoiceParticipantStatus {
  if (!hasLiveAudioContext || !session) {
    if (connectionState === "connecting" && isSelf && pendingLocalAudio) {
      const pendingAudio = resolveLocalVoiceAudioState(null, pendingLocalAudio);
      return {
        isMuted: pendingAudio.isMuted,
        isDeafened: pendingAudio.isDeafened,
        isLive: false,
        liveMediaKind: null,
        primaryVideoPublication: null,
        hasCaptureAudio: false,
        captureAudioSourceKind: null,
      };
    }
    return {
      isMuted: false,
      isDeafened: false,
      isLive: false,
      liveMediaKind: null,
      primaryVideoPublication: null,
      hasCaptureAudio: false,
      captureAudioSourceKind: null,
    };
  }

  const localAudio = resolveLocalVoiceAudioState(session);
  const isDeafened = isSelf && localAudio.isDeafened;
  const isMuted = deriveMutedState({
    identities,
    isSelf,
    localAudio,
    session,
    localDeviceId,
  });

  const matchingPublications = selectCanonicalParticipantVideoPublications({
    userId,
    identities,
    isSelf,
    publications: session.videoPublications,
    participantUserIds: session.participantUserIds,
    knownUserIds,
    session,
    localDeviceId,
  });
  const primaryVideoPublication = selectCanonicalParticipantVideoPublication(
    matchingPublications,
  );
  const hasScreenShare =
    matchingPublications.some((publication) => publication.source === "screen_share")
    || (isSelf && session.isScreenSharing);
  const hasCamera =
    matchingPublications.some((publication) => publication.source === "camera")
    || (isSelf && session.isCameraSharing);
  const liveMediaKind = resolveLiveMediaKind(hasScreenShare, hasCamera);
  const captureAudioSourceKind = resolveParticipantCaptureAudioSourceKind({
    userId,
    identities,
    isSelf,
    session,
    knownUserIds,
    localDeviceId,
  });

  return {
    isMuted,
    isDeafened,
    isLive: liveMediaKind !== null,
    liveMediaKind,
    primaryVideoPublication,
    hasCaptureAudio: captureAudioSourceKind !== null,
    captureAudioSourceKind,
  };
}
