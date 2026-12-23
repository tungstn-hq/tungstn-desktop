import type {
  Participant,
  Room,
} from "livekit-client";
import { Track } from "livekit-client";
import type {
  VoiceAudioPublication,
  VoiceAudioTrack,
  VoiceAudioTrackSource,
  VoiceSession,
  VoiceVideoPublication,
  VoiceVideoTrack,
  VoiceVideoTrackSource,
} from "../model/voice-types";

export function collectParticipants(room: Room): string[] {
  const ids: string[] = [room.localParticipant.identity];
  for (const p of room.remoteParticipants.values()) {
    if (p.identity) ids.push(p.identity);
  }
  return ids;
}

export function isShareableVideoSource(
  source: Track.Source,
): source is VoiceVideoTrackSource {
  return source === Track.Source.Camera || source === Track.Source.ScreenShare;
}

function isShareableAudioSource(
  source: Track.Source,
): source is VoiceAudioTrackSource {
  return (
    source === Track.Source.Microphone ||
    source === Track.Source.ScreenShareAudio ||
    source === Track.Source.Camera
  );
}

function collectParticipantVideoTracks(
  participant: Participant,
): VoiceVideoTrack[] {
  const tracks: VoiceVideoTrack[] = [];
  for (const publication of participant.videoTrackPublications.values()) {
    if (!isShareableVideoSource(publication.source)) continue;
    if (publication.isMuted) continue;
    if (!publication.isSubscribed) continue;
    if (!publication.track || publication.track.kind !== Track.Kind.Video)
      continue;
    tracks.push({
      participantIdentity: participant.identity,
      trackSid: publication.trackSid,
      source: publication.source,
      track: publication.track as Track<Track.Kind.Video>,
    });
  }
  return tracks;
}

function collectParticipantVideoPublications(
  participant: Participant,
): VoiceVideoPublication[] {
  const publications: VoiceVideoPublication[] = [];
  for (const publication of participant.videoTrackPublications.values()) {
    if (!isShareableVideoSource(publication.source)) continue;
    if (publication.isMuted) continue;
    publications.push({
      participantIdentity: participant.identity,
      trackSid: publication.trackSid,
      source: publication.source,
    });
  }
  return publications;
}

function collectParticipantAudioPublications(
  participant: Participant,
): VoiceAudioPublication[] {
  const publications: VoiceAudioPublication[] = [];
  for (const publication of participant.audioTrackPublications?.values() ?? []) {
    if (!isShareableAudioSource(publication.source)) continue;
    if (publication.isMuted) continue;
    publications.push({
      participantIdentity: participant.identity,
      trackSid: publication.trackSid,
      source: publication.source,
    });
  }
  return publications;
}

function collectParticipantAudioTracks(
  participant: Participant,
): VoiceAudioTrack[] {
  const tracks: VoiceAudioTrack[] = [];
  for (const publication of participant.audioTrackPublications?.values() ?? []) {
    if (!isShareableAudioSource(publication.source)) continue;
    if (!publication.track || publication.track.kind !== Track.Kind.Audio)
      continue;
    tracks.push({
      participantIdentity: participant.identity,
      trackSid: publication.trackSid,
      source: publication.source,
      track: publication.track as Track<Track.Kind.Audio>,
    });
  }
  return tracks;
}

export function collectVideoTracks(room: Room): VoiceVideoTrack[] {
  return [
    ...collectParticipantVideoTracks(room.localParticipant),
    ...Array.from(room.remoteParticipants.values()).flatMap((participant) =>
      collectParticipantVideoTracks(participant),
    ),
  ];
}

export function collectVideoPublications(room: Room): VoiceVideoPublication[] {
  return [
    ...collectParticipantVideoPublications(room.localParticipant),
    ...Array.from(room.remoteParticipants.values()).flatMap((participant) =>
      collectParticipantVideoPublications(participant),
    ),
  ];
}

export function collectAudioPublications(room: Room): VoiceAudioPublication[] {
  return [
    ...collectParticipantAudioPublications(room.localParticipant),
    ...Array.from(room.remoteParticipants.values()).flatMap((participant) =>
      collectParticipantAudioPublications(participant),
    ),
  ];
}

export function collectAudioTracks(room: Room): VoiceAudioTrack[] {
  return [
    ...collectParticipantAudioTracks(room.localParticipant),
    ...Array.from(room.remoteParticipants.values()).flatMap((participant) =>
      collectParticipantAudioTracks(participant),
    ),
  ];
}

export function withMediaTrackState(
  session: VoiceSession,
  room: Room,
): VoiceSession {
  return {
    ...session,
    isCameraSharing: room.localParticipant.isCameraEnabled,
    isScreenSharing: room.localParticipant.isScreenShareEnabled,
    videoPublications: collectVideoPublications(room),
    videoTracks: collectVideoTracks(room),
    audioPublications: collectAudioPublications(room),
    audioTracks: collectAudioTracks(room),
  };
}
