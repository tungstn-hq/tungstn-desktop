import { describe, expect, it, vi } from "vitest";
import {
  Track,
  type RemoteParticipant,
  type RemoteTrackPublication,
  type Room,
} from "livekit-client";
import { VoiceParticipantMediaRecovery } from "../e2ee/e2ee";
import { setRemoteVideoTrackWatchState } from "./remote-video-watch";

function remotePublication(
  trackSid = "TR_VIDEO",
  overrides: Partial<RemoteTrackPublication> = {},
): RemoteTrackPublication {
  return {
    trackSid,
    kind: Track.Kind.Video,
    source: Track.Source.ScreenShare,
    isMuted: false,
    isSubscribed: false,
    permissionStatus: "allowed",
    setSubscribed: vi.fn(),
    ...overrides,
  } as unknown as RemoteTrackPublication;
}

function remoteAudioPublication(
  trackSid = "TR_SCREEN_AUDIO",
  source: Track.Source = Track.Source.ScreenShareAudio,
  overrides: Partial<RemoteTrackPublication> = {},
): RemoteTrackPublication {
  return {
    trackSid,
    kind: Track.Kind.Audio,
    source,
    isMuted: false,
    isSubscribed: false,
    permissionStatus: "allowed",
    setSubscribed: vi.fn(),
    ...overrides,
  } as unknown as RemoteTrackPublication;
}

function remoteParticipant(
  identity = "@alice:example.org:DEVICE",
  videoPublications: RemoteTrackPublication | RemoteTrackPublication[] = remotePublication(),
  audioPublications: RemoteTrackPublication[] = [],
): RemoteParticipant {
  const videos = Array.isArray(videoPublications)
    ? videoPublications
    : [videoPublications];
  return {
    identity,
    videoTrackPublications: new Map(videos.map((pub) => [pub.trackSid, pub])),
    audioTrackPublications: new Map(
      audioPublications.map((pub) => [pub.trackSid, pub]),
    ),
  } as unknown as RemoteParticipant;
}

function remoteRoom(participant: RemoteParticipant): Room {
  return {
    remoteParticipants: new Map([[participant.identity, participant]]),
    getParticipantByIdentity: vi.fn((identity: string) =>
      identity === participant.identity ? participant : undefined,
    ),
  } as unknown as Room;
}

describe("setRemoteVideoTrackWatchState", () => {
  it("marks a remote video as watched and subscribes the publication", () => {
    const mediaRecovery = new VoiceParticipantMediaRecovery();
    const watchedSpy = vi.spyOn(mediaRecovery, "markRemoteVideoTrackWatched");
    const publication = remotePublication();
    const participant = remoteParticipant("@alice:example.org:DEVICE", publication);
    const room = remoteRoom(participant);

    const updated = setRemoteVideoTrackWatchState({
      mediaRecovery,
      room,
      sessionId: "session-1",
      participantIdentity: participant.identity,
      trackSid: publication.trackSid,
      watched: true,
    });

    expect(updated).toBe(true);
    expect(watchedSpy).toHaveBeenCalledWith(
      "session-1",
      participant.identity,
      publication.trackSid,
    );
    expect(publication.setSubscribed).toHaveBeenCalledWith(true);
  });

  it("marks a remote video as unwatched and unsubscribes the publication", () => {
    const mediaRecovery = new VoiceParticipantMediaRecovery();
    const unwatchedSpy = vi.spyOn(
      mediaRecovery,
      "markRemoteVideoTrackUnwatched",
    );
    const publication = remotePublication();
    const participant = remoteParticipant("@alice:example.org:DEVICE", publication);
    const room = remoteRoom(participant);

    const updated = setRemoteVideoTrackWatchState({
      mediaRecovery,
      room,
      sessionId: "session-1",
      participantIdentity: participant.identity,
      trackSid: publication.trackSid,
      watched: false,
    });

    expect(updated).toBe(true);
    expect(unwatchedSpy).toHaveBeenCalledWith(
      "session-1",
      participant.identity,
      publication.trackSid,
    );
    expect(publication.setSubscribed).toHaveBeenCalledWith(false);
  });

  it("returns false when the remote publication is missing", () => {
    const mediaRecovery = new VoiceParticipantMediaRecovery();
    const participant = remoteParticipant();
    const room = remoteRoom(participant);

    const updated = setRemoteVideoTrackWatchState({
      mediaRecovery,
      room,
      sessionId: "session-1",
      participantIdentity: participant.identity,
      trackSid: "missing",
      watched: true,
    });

    expect(updated).toBe(false);
  });

  it("gates ScreenShareAudio subscription on remote video watch state and deafened state", () => {
    const mediaRecovery = new VoiceParticipantMediaRecovery();
    const screenPub = remotePublication("TR_SCREEN", {
      source: Track.Source.ScreenShare,
    });
    const screenAudioPub = remoteAudioPublication(
      "TR_SCREEN_AUDIO",
      Track.Source.ScreenShareAudio,
    );
    const micAudioPub = remoteAudioPublication(
      "TR_MIC",
      Track.Source.Microphone,
    );
    const participant = remoteParticipant(
      "@alice:example.org:DEVICE",
      [screenPub],
      [screenAudioPub, micAudioPub],
    );
    const room = remoteRoom(participant);

    // Watch screen share -> subscribes both video and ScreenShareAudio (touches neither mic nor deafened).
    setRemoteVideoTrackWatchState({
      mediaRecovery,
      room,
      sessionId: "session-1",
      participantIdentity: participant.identity,
      trackSid: screenPub.trackSid,
      watched: true,
      isDeafened: false,
    });
    expect(screenPub.setSubscribed).toHaveBeenLastCalledWith(true);
    expect(screenAudioPub.setSubscribed).toHaveBeenLastCalledWith(true);
    expect(micAudioPub.setSubscribed).not.toHaveBeenCalled();

    // Stop watching screen share -> unsubscribes both video and ScreenShareAudio.
    setRemoteVideoTrackWatchState({
      mediaRecovery,
      room,
      sessionId: "session-1",
      participantIdentity: participant.identity,
      trackSid: screenPub.trackSid,
      watched: false,
      isDeafened: false,
    });
    expect(screenPub.setSubscribed).toHaveBeenLastCalledWith(false);
    expect(screenAudioPub.setSubscribed).toHaveBeenLastCalledWith(false);

    // Watch while deafened -> subscribes video but keeps ScreenShareAudio unsubscribed.
    setRemoteVideoTrackWatchState({
      mediaRecovery,
      room,
      sessionId: "session-1",
      participantIdentity: participant.identity,
      trackSid: screenPub.trackSid,
      watched: true,
      isDeafened: true,
    });
    expect(screenPub.setSubscribed).toHaveBeenLastCalledWith(true);
    expect(screenAudioPub.setSubscribed).toHaveBeenLastCalledWith(false);
  });

  it("unsubscribes ScreenShareAudio when screen share is unwatched even if camera remains watched", () => {
    const mediaRecovery = new VoiceParticipantMediaRecovery();
    const screenPub = remotePublication("TR_SCREEN", {
      source: Track.Source.ScreenShare,
      isSubscribed: true,
    });
    const cameraPub = remotePublication("TR_CAM", {
      source: Track.Source.Camera,
      isSubscribed: true,
    });
    const screenAudioPub = remoteAudioPublication(
      "TR_SCREEN_AUDIO",
      Track.Source.ScreenShareAudio,
    );
    const participant = remoteParticipant(
      "@alice:example.org:DEVICE",
      [screenPub, cameraPub],
      [screenAudioPub],
    );
    const room = remoteRoom(participant);

    setRemoteVideoTrackWatchState({
      mediaRecovery,
      room,
      sessionId: "session-1",
      participantIdentity: participant.identity,
      trackSid: screenPub.trackSid,
      watched: false,
      isDeafened: false,
    });

    expect(screenPub.setSubscribed).toHaveBeenCalledWith(false);
    expect(screenAudioPub.setSubscribed).toHaveBeenCalledWith(false);
  });

  it("skips ScreenShareAudio during E2EE media recovery unless the participant's video is watched", () => {
    const mediaRecovery = new VoiceParticipantMediaRecovery();
    const screenPub = remotePublication("TR_SCREEN", {
      source: Track.Source.ScreenShare,
      isSubscribed: false,
    });
    const screenAudioPub = remoteAudioPublication(
      "TR_SCREEN_AUDIO",
      Track.Source.ScreenShareAudio,
      { isSubscribed: false },
    );
    const micAudioPub = remoteAudioPublication(
      "TR_MIC",
      Track.Source.Microphone,
      { isSubscribed: false },
    );
    const participant = remoteParticipant(
      "@alice:example.org:DEVICE",
      [screenPub],
      [screenAudioPub, micAudioPub],
    );
    const room = remoteRoom(participant);

    // Unwatched screen share -> recovery subscribes mic, NOT ScreenShareAudio.
    mediaRecovery.recover({
      room,
      participantIdentity: participant.identity,
      sessionId: "session-1",
      activeSessionId: "session-1",
    });
    expect(micAudioPub.setSubscribed).toHaveBeenCalledWith(true);
    expect(screenAudioPub.setSubscribed).not.toHaveBeenCalled();

    // When deafened, recovery skips ScreenShareAudio even when video is watched.
    (screenPub as unknown as { isSubscribed: boolean }).isSubscribed = true;
    mediaRecovery.recover({
      room,
      participantIdentity: participant.identity,
      sessionId: "session-1",
      activeSessionId: "session-1",
      isDeafened: true,
    });
    expect(screenAudioPub.setSubscribed).not.toHaveBeenCalled();

    // Once undeafened and screen share video is subscribed and watched -> recovery subscribes ScreenShareAudio.
    mediaRecovery.recover({
      room,
      participantIdentity: participant.identity,
      sessionId: "session-1",
      activeSessionId: "session-1",
      isDeafened: false,
    });
    expect(screenAudioPub.setSubscribed).toHaveBeenCalledWith(true);
  });
});
