import {
  Track,
  type RemoteParticipant,
  type RemoteTrackPublication,
  type Room,
} from "livekit-client";
import type { VoiceParticipantMediaRecovery } from "../e2ee/e2ee";

/**
 * Mirrors Rust `NativeRemoteVideoController::capture_video_watch_state`:
 * ScreenShareAudio should only be subscribed while an unmuted ScreenShare video
 * is watched (or a Camera video is watched when no unmuted ScreenShare video is
 * published by that participant).
 */
export function participantHasWatchedCaptureVideo(
  participant: Pick<RemoteParticipant, "videoTrackPublications">,
  isVideoPublicationWatched: (videoPub: RemoteTrackPublication) => boolean,
): boolean {
  let hasUnmutedScreenShareVideo = false;
  let screenShareVideoWatched = false;
  let cameraVideoWatched = false;
  for (const videoPub of participant.videoTrackPublications?.values() ?? []) {
    if (videoPub.isMuted) continue;
    const isThisVideoWatched = isVideoPublicationWatched(videoPub);
    if (videoPub.source === Track.Source.ScreenShare) {
      hasUnmutedScreenShareVideo = true;
      if (isThisVideoWatched) screenShareVideoWatched = true;
    } else if (isThisVideoWatched) {
      cameraVideoWatched = true;
    }
  }
  return (
    screenShareVideoWatched
    || (!hasUnmutedScreenShareVideo && cameraVideoWatched)
  );
}

interface RemoteVideoWatchOptions {
  mediaRecovery: VoiceParticipantMediaRecovery;
  room: Room | null;
  sessionId: string;
  participantIdentity: string;
  trackSid: string;
  watched: boolean;
  isDeafened?: boolean;
}

export function setRemoteVideoTrackWatchState({
  mediaRecovery,
  room,
  sessionId,
  participantIdentity,
  trackSid,
  watched,
  isDeafened = false,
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

  // Mirror Rust NativeRemoteVideoController::should_subscribe_to_publication:
  // subscribe ScreenShareAudio only while the participant's screen share video
  // is watched (or their camera video is watched when no unmuted screen share
  // video is present) and the local user is not deafened.
  const hasWatchedCaptureVideo = participantHasWatchedCaptureVideo(
    participant,
    (videoPub) =>
      videoPub.trackSid === publication.trackSid ? watched : videoPub.isSubscribed,
  );
  const shouldSubscribeCaptureAudio = hasWatchedCaptureVideo && !isDeafened;
  for (const audioPub of participant.audioTrackPublications?.values() ?? []) {
    if (audioPub.source === Track.Source.ScreenShareAudio) {
      audioPub.setSubscribed(shouldSubscribeCaptureAudio);
    }
  }

  return true;
}
