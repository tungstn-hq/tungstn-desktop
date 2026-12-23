import type { Room } from "livekit-client";
import type { VoiceParticipantMediaRecovery } from "../e2ee/e2ee";

interface RemoteVideoWatchOptions {
  mediaRecovery: VoiceParticipantMediaRecovery;
  room: Room | null;
  sessionId: string;
  participantIdentity: string;
  trackSid: string;
  watched: boolean;
}

export function setRemoteVideoTrackWatchState({
  mediaRecovery,
  room,
  sessionId,
  participantIdentity,
  trackSid,
  watched,
}: RemoteVideoWatchOptions): boolean {
  const remoteVideo = mediaRecovery.findRemoteVideoPublication(
    room,
    participantIdentity,
    trackSid,
  );
  if (!remoteVideo) return false;

  const { participant, publication } = remoteVideo;
  if (watched) {
    mediaRecovery.markRemoteVideoTrackWatched(
      sessionId,
      participant.identity,
      publication.trackSid,
    );
  } else {
    mediaRecovery.markRemoteVideoTrackUnwatched(
      sessionId,
      participant.identity,
      publication.trackSid,
    );
  }
  publication.setSubscribed(watched);
  return true;
}
