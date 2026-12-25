import { Track } from "livekit-client";
import type {
  VoipE2eeStatus,
  VoipMediaParticipant,
  VoipMediaPublicationSource,
  VoipMediaSessionSnapshot,
  VoipRoomParticipant,
} from "@/core/types";
import { createParticipantUserIdMap } from "@/shared/matrix-participant-identity";
import type {
  VoiceAudioPublication,
  VoiceAudioTrackSource,
  VoiceSession,
} from "../model/voice-types";
import {
  reconcileWatchedVideoState,
  voiceVideoStreamKey,
} from "../model/watched-streams";
import type { VoiceSessionSnapshot } from "./session";

interface CreateNativeVoiceSessionSnapshotOptions {
  media: VoipMediaSessionSnapshot;
  sessionId: string;
  roomId: string;
  clientId: string;
  liveKitServerUrl: string;
  e2eeStatus: VoipE2eeStatus;
  participantMemberships: readonly VoipRoomParticipant[];
}

function nativeVideoSource(
  source: VoipMediaPublicationSource,
): Track.Source.Camera | Track.Source.ScreenShare | null {
  if (source === "camera") return Track.Source.Camera;
  if (source === "screen_share") return Track.Source.ScreenShare;
  return null;
}

function nativeAudioSource(
  source: VoipMediaPublicationSource,
): VoiceAudioTrackSource | null {
  if (source === "microphone") return Track.Source.Microphone;
  if (source === "screen_share_audio") return Track.Source.ScreenShareAudio;
  if (source === "camera") return Track.Source.Camera;
  return null;
}

const SOUNDBOARD_COMPAT_TRACK_NAME = "com.tungstn.soundboard.compat";

function nativeAudioPublications(
  media: VoipMediaSessionSnapshot,
): VoiceAudioPublication[] {
  return media.participants.flatMap((participant) =>
    participant.publications.flatMap((publication) => {
      if (
        publication.kind !== "audio"
        || publication.muted
        || publication.name === SOUNDBOARD_COMPAT_TRACK_NAME
      ) {
        return [];
      }
      const source = nativeAudioSource(publication.source);
      if (!source) return [];
      return [{
        participantIdentity: participant.identity,
        trackSid: publication.id,
        source,
      }];
    }),
  );
}

function nativeVideoPublications(
  media: VoipMediaSessionSnapshot,
): VoiceSession["videoPublications"] {
  return media.participants.flatMap((participant) =>
    participant.publications.flatMap((publication) => {
      if (publication.kind !== "video" || publication.muted) return [];
      const source = nativeVideoSource(publication.source);
      if (!source) return [];
      return [{
        participantIdentity: participant.identity,
        trackSid: publication.id,
        source,
      }];
    }),
  );
}

function nativeSubscribedRemoteVideoStreamKeys(
  roomId: string,
  media: VoipMediaSessionSnapshot,
): string[] {
  return media.participants.flatMap((participant) => {
    if (participant.local) return [];
    return participant.publications.flatMap((publication) => {
      if (
        publication.kind !== "video"
        || publication.muted
        || publication.subscription !== "subscribed"
      ) {
        return [];
      }
      const source = nativeVideoSource(publication.source);
      if (!source) return [];
      return [
        voiceVideoStreamKey(roomId, {
          participantIdentity: participant.identity,
          trackSid: publication.id,
        }),
      ];
    });
  });
}

function nativeVideoTracks(
  media: VoipMediaSessionSnapshot,
): VoiceSession["videoTracks"] {
  return media.participants.flatMap((participant) => {
    return participant.publications.flatMap((publication) => {
      const expectedSubscription = participant.local ? "local" : "subscribed";
      if (
        publication.kind !== "video"
        || publication.muted
        || publication.subscription !== expectedSubscription
      ) {
        return [];
      }
      const source = nativeVideoSource(publication.source);
      if (!source) return [];
      if (participant.local && source !== Track.Source.ScreenShare) return [];
      return [{
        frameSourceId: participant.local ? publication.name : publication.id,
        local: participant.local,
        native: true as const,
        participantIdentity: participant.identity,
        trackSid: publication.id,
        source,
      }];
    });
  });
}

function nativeParticipantMuteStates(
  participants: readonly VoipMediaParticipant[],
): Record<string, boolean> {
  return Object.fromEntries(
    participants.map((participant) => {
      const microphone = participant.publications.find(
        (publication) =>
          publication.source === "microphone"
          && publication.name !== SOUNDBOARD_COMPAT_TRACK_NAME,
      );
      return [participant.identity, microphone?.muted ?? true];
    }),
  );
}

function mergeParticipantIdentityHints(
  memberships: readonly VoipRoomParticipant[],
  existing: Readonly<Record<string, string>> = {},
): Record<string, string> {
  const next: Record<string, string> = { ...existing };
  for (const membership of memberships) {
    for (const hint of membership.participant_identity_hints) {
      next[hint] = membership.user_id;
    }
  }
  return next;
}

function nativeParticipantUserIds(
  participants: readonly string[],
  memberships: readonly VoipRoomParticipant[],
  existing: Readonly<Record<string, string>> = {},
): Record<string, string> {
  const resolved = createParticipantUserIdMap(participants, memberships);
  for (const participant of participants) {
    if (!resolved[participant] && existing[participant]) {
      resolved[participant] = existing[participant];
    }
  }
  return resolved;
}

function localVideoPublicationState(media: VoipMediaSessionSnapshot) {
  const localParticipant = media.participants.find(
    (participant) => participant.local,
  );
  const publications = localParticipant?.publications ?? [];
  return {
    camera: publications.some(
      (publication) => publication.source === "camera" && !publication.muted,
    ),
    screenShare: publications.some(
      (publication) => publication.source === "screen_share" && !publication.muted,
    ),
  };
}

function retainArray<T>(
  previous: T[],
  next: T[],
  equal: (left: T, right: T) => boolean = Object.is,
): T[] {
  if (
    previous.length === next.length
    && previous.every((value, index) => {
      const candidate = next[index];
      return candidate !== undefined && equal(value, candidate);
    })
  ) {
    return previous;
  }
  return next.map((value) =>
    previous.find((candidate) => equal(candidate, value)) ?? value
  );
}

function retainRecord<T>(
  previous: Record<string, T>,
  next: Record<string, T>,
): Record<string, T> {
  const previousKeys = Object.keys(previous);
  const nextKeys = Object.keys(next);
  if (
    previousKeys.length === nextKeys.length
    && nextKeys.every((key) => Object.is(previous[key], next[key]))
  ) {
    return previous;
  }
  return next;
}

function sameVideoPublication(
  left: VoiceSession["videoPublications"][number],
  right: VoiceSession["videoPublications"][number],
): boolean {
  return left.participantIdentity === right.participantIdentity
    && left.trackSid === right.trackSid
    && left.source === right.source;
}

function sameAudioPublication(
  left: VoiceAudioPublication,
  right: VoiceAudioPublication,
): boolean {
  return left.participantIdentity === right.participantIdentity
    && left.trackSid === right.trackSid
    && left.source === right.source;
}

function sameVideoTrack(
  left: VoiceSession["videoTracks"][number],
  right: VoiceSession["videoTracks"][number],
): boolean {
  if (
    left.native !== right.native
    || left.participantIdentity !== right.participantIdentity
    || left.trackSid !== right.trackSid
    || left.source !== right.source
  ) {
    return false;
  }
  if (left.native && right.native) {
    return left.local === right.local
      && left.frameSourceId === right.frameSourceId;
  }
  return !left.native && !right.native && left.track === right.track;
}

export function createNativeVoiceSessionSnapshot({
  media,
  sessionId,
  roomId,
  clientId,
  liveKitServerUrl,
  e2eeStatus,
  participantMemberships,
}: CreateNativeVoiceSessionSnapshotOptions): VoiceSessionSnapshot {
  const participants = media.participants.map(({ identity }) => identity);
  const localVideo = localVideoPublicationState(media);
  const videoPublications = nativeVideoPublications(media);
  const watchedState = reconcileWatchedVideoState({
    roomId,
    videoPublications,
    subscribedRemoteStreamKeys: nativeSubscribedRemoteVideoStreamKeys(roomId, media),
  });
  return {
    sessionId,
    roomId,
    clientId,
    liveKitServerUrl,
    isDeafened: media.audio.deafened,
    microphoneState: "ready",
    e2eeRequired: e2eeStatus.e2ee_required,
    e2eeEnabled: e2eeStatus.enabled,
    e2eeSetup: e2eeStatus.has_setup,
    e2eeKeyId: e2eeStatus.key_id,
    e2eeAuthority: e2eeStatus.authority,
    e2eeVerificationRequired: e2eeStatus.verification_required,
    e2eeError: e2eeStatus.error_message,
    participants,
    participantUserIds: nativeParticipantUserIds(participants, participantMemberships),
    participantIdentityHints: mergeParticipantIdentityHints(participantMemberships),
    activeSpeakers: media.participants
      .filter(({ speaking }) => speaking)
      .map(({ identity }) => identity),
    participantMuteStates: nativeParticipantMuteStates(media.participants),
    isCameraSharing: localVideo.camera,
    isCameraSharingPending: false,
    isScreenSharing: localVideo.screenShare,
    isScreenSharingPending: false,
    mediaError: media.lifecycle === "failed" ? "Native media session failed" : null,
    videoPublications,
    videoTracks: nativeVideoTracks(media),
    audioPublications: nativeAudioPublications(media),
    audioTracks: [],
    nativeMedia: media,
    watchedVideoStreamKeys: watchedState.watchedVideoStreamKeys,
    activePipStreamKey: watchedState.activePipStreamKey,
    focusedUserId: null,
  };
}

export function applyNativeParticipantMemberships(
  session: VoiceSession,
  memberships: readonly VoipRoomParticipant[],
): VoiceSession {
  const participantIdentityHints = retainRecord(
    session.participantIdentityHints ?? {},
    mergeParticipantIdentityHints(memberships, session.participantIdentityHints),
  );
  const participantUserIds = retainRecord(
    session.participantUserIds,
    nativeParticipantUserIds(
      session.participants,
      memberships,
      { ...participantIdentityHints, ...session.participantUserIds },
    ),
  );
  if (
    participantUserIds === session.participantUserIds
    && participantIdentityHints === session.participantIdentityHints
  ) {
    return session;
  }
  return {
    ...session,
    participantUserIds,
    participantIdentityHints,
  };
}

export function applyNativeMediaSnapshot(
  session: VoiceSession,
  media: VoipMediaSessionSnapshot,
  suppressedStreamKeys?: ReadonlySet<string>,
): VoiceSession {
  const participants = retainArray(
    session.participants,
    media.participants.map(({ identity }) => identity),
  );
  const localVideo = localVideoPublicationState(media);
  const participantUserIds = retainRecord(
    session.participantUserIds,
    nativeParticipantUserIds(
      participants,
      [],
      { ...session.participantIdentityHints, ...session.participantUserIds },
    ),
  );
  const participantMuteStates = retainRecord(
    session.participantMuteStates,
    nativeParticipantMuteStates(media.participants),
  );
  const videoPublications = retainArray(
    session.videoPublications,
    nativeVideoPublications(media),
    sameVideoPublication,
  );
  const videoTracks = retainArray(
    session.videoTracks,
    nativeVideoTracks(media),
    sameVideoTrack,
  );
  const audioPublications = retainArray(
    session.audioPublications ?? [],
    nativeAudioPublications(media),
    sameAudioPublication,
  );
  const watchedState = reconcileWatchedVideoState({
    roomId: session.roomId,
    existingWatchedKeys: session.watchedVideoStreamKeys,
    existingActivePipKey: session.activePipStreamKey,
    videoPublications,
    subscribedRemoteStreamKeys: nativeSubscribedRemoteVideoStreamKeys(
      session.roomId,
      media,
    ),
    suppressedStreamKeys,
  });
  return {
    ...session,
    isMuted: media.audio.microphone_muted || media.audio.deafened,
    isDeafened: media.audio.deafened,
    participants,
    participantUserIds,
    activeSpeakers: session.activeSpeakers,
    participantMuteStates,
    isCameraSharing: localVideo.camera,
    isScreenSharing: localVideo.screenShare,
    mediaError:
      media.lifecycle === "failed"
        ? "Native media session failed"
        : session.mediaError,
    videoPublications,
    videoTracks,
    audioPublications,
    audioTracks: session.audioTracks.length === 0 ? session.audioTracks : [],
    nativeMedia: media,
    watchedVideoStreamKeys: watchedState.watchedVideoStreamKeys,
    activePipStreamKey: watchedState.activePipStreamKey,
  };
}
