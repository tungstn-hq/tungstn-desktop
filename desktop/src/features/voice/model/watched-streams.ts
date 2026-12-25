import { matchesMatrixUserIdentity, resolveParticipantUserId } from "@/shared/matrix-participant-identity";
import { resolveSessionLocalParticipantIdentity } from "./voice-participant-status";
import type {
  VoiceSession,
  VoiceVideoPublication,
  VoiceVideoTrack,
} from "./voice-types";

export function voiceVideoStreamKey(
  roomId: string,
  stream: Pick<VoiceVideoPublication, "participantIdentity" | "trackSid">,
): string {
  return `${roomId}:${stream.participantIdentity}:${stream.trackSid}`;
}

export function isRemoteVideoPublication(
  session: Pick<VoiceSession, "nativeMedia" | "participants" | "participantUserIds">,
  publication: Pick<VoiceVideoPublication, "participantIdentity">,
  localUserId?: string | null,
): boolean {
  if (session.nativeMedia) {
    const participant = session.nativeMedia.participants.find(
      (entry) => entry.identity === publication.participantIdentity,
    );
    if (participant) return !participant.local;
  }
  const localIdentity = resolveSessionLocalParticipantIdentity(session)
    ?? (!session.nativeMedia ? (session.participants[0] ?? null) : null);
  if (localIdentity && publication.participantIdentity === localIdentity) {
    return false;
  }
  if (localUserId) {
    const resolvedUserId = resolveParticipantUserId(
      publication.participantIdentity,
      session.participantUserIds,
    );
    if (matchesMatrixUserIdentity(resolvedUserId, localUserId)) {
      return false;
    }
  }
  return true;
}

export function pickDefaultActivePipStreamKey(
  roomId: string,
  watchedStreamKeys: readonly string[],
  videoPublications: readonly VoiceVideoPublication[],
): string | null {
  if (watchedStreamKeys.length === 0) return null;
  const publicationByKey = new Map<string, VoiceVideoPublication>();
  for (const publication of videoPublications) {
    publicationByKey.set(voiceVideoStreamKey(roomId, publication), publication);
  }
  for (let index = watchedStreamKeys.length - 1; index >= 0; index -= 1) {
    const key = watchedStreamKeys[index];
    if (!key) continue;
    const publication = publicationByKey.get(key);
    if (publication?.source === "screen_share") {
      return key;
    }
  }
  for (let index = watchedStreamKeys.length - 1; index >= 0; index -= 1) {
    const key = watchedStreamKeys[index];
    if (key && publicationByKey.has(key)) {
      return key;
    }
  }
  return null;
}

interface ReconcileWatchedVideoStateOptions {
  roomId: string;
  existingWatchedKeys?: readonly string[];
  existingActivePipKey?: string | null;
  videoPublications: readonly VoiceVideoPublication[];
  subscribedRemoteStreamKeys: readonly string[];
  suppressedStreamKeys?: ReadonlySet<string>;
}

export interface ReconciledWatchedVideoState {
  watchedVideoStreamKeys: string[];
  activePipStreamKey: string | null;
}

export function reconcileWatchedVideoState({
  roomId,
  existingWatchedKeys = [],
  existingActivePipKey = null,
  videoPublications,
  subscribedRemoteStreamKeys,
  suppressedStreamKeys,
}: ReconcileWatchedVideoStateOptions): ReconciledWatchedVideoState {
  const activePubKeySet = new Set(
    videoPublications.map((publication) => voiceVideoStreamKey(roomId, publication)),
  );
  const nextWatched: string[] = [];
  const seen = new Set<string>();

  for (const key of existingWatchedKeys) {
    if (!activePubKeySet.has(key) || seen.has(key)) continue;
    seen.add(key);
    nextWatched.push(key);
  }

  for (const key of subscribedRemoteStreamKeys) {
    if (suppressedStreamKeys?.has(key)) continue;
    if (!activePubKeySet.has(key) || seen.has(key)) continue;
    seen.add(key);
    nextWatched.push(key);
  }

  const unchangedKeys =
    nextWatched.length === existingWatchedKeys.length
    && nextWatched.every((key, index) => key === existingWatchedKeys[index]);
  const watchedVideoStreamKeys = unchangedKeys
    ? (existingWatchedKeys as string[])
    : nextWatched;

  const activePipStreamKey =
    existingActivePipKey && seen.has(existingActivePipKey)
      ? existingActivePipKey
      : pickDefaultActivePipStreamKey(roomId, watchedVideoStreamKeys, videoPublications);

  return {
    watchedVideoStreamKeys,
    activePipStreamKey,
  };
}

export interface WatchedRemoteStreamEntry {
  streamKey: string;
  publication: VoiceVideoPublication;
  videoTrack: VoiceVideoTrack | null;
  userId: string;
  hasCaptureAudio: boolean;
}

export function selectWatchedRemoteStreams(
  session: VoiceSession | null | undefined,
  localUserId?: string | null,
): WatchedRemoteStreamEntry[] {
  if (!session) return [];
  const watchedKeys = session.watchedVideoStreamKeys ?? [];
  if (watchedKeys.length === 0) return [];

  const publicationByKey = new Map<string, VoiceVideoPublication>();
  for (const publication of session.videoPublications) {
    if (!isRemoteVideoPublication(session, publication, localUserId)) continue;
    publicationByKey.set(voiceVideoStreamKey(session.roomId, publication), publication);
  }

  const audioPublications = session.audioPublications ?? [];
  const entries: WatchedRemoteStreamEntry[] = [];
  for (const streamKey of watchedKeys) {
    const publication = publicationByKey.get(streamKey);
    if (!publication) continue;
    const videoTrack = session.videoTracks.find(
      (track) =>
        track.participantIdentity === publication.participantIdentity
        && track.trackSid === publication.trackSid,
    ) ?? null;
    const userId = resolveParticipantUserId(
      publication.participantIdentity,
      session.participantUserIds,
    );
    const hasCaptureAudio = audioPublications.some(
      (audioPub) =>
        audioPub.participantIdentity === publication.participantIdentity
        && (audioPub.source === "screen_share_audio" || audioPub.source === "camera"),
    ) || session.audioTracks.some(
      (audioTrack) =>
        audioTrack.participantIdentity === publication.participantIdentity
        && (audioTrack.source === "screen_share_audio" || audioTrack.source === "camera"),
    );
    entries.push({
      streamKey,
      publication,
      videoTrack,
      userId,
      hasCaptureAudio,
    });
  }
  return entries;
}
