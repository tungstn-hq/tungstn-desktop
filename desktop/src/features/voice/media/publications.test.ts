// @vitest-environment happy-dom

import type {
  Participant,
  Room,
  Track,
} from "livekit-client";
import { describe, expect, it } from "vitest";
import { Track as LiveKitTrack } from "livekit-client";
import {
  collectAudioTracks,
  collectParticipants,
  collectVideoPublications,
  collectVideoTracks,
  withMediaTrackState,
} from "./publications";
import type { VoiceSession } from "../model/voice-types";

function createTrack(kind: LiveKitTrack.Kind): Track {
  return { kind } as Track;
}

function createVideoPublication(options: {
  source: LiveKitTrack.Source;
  trackSid: string;
  isMuted?: boolean;
  isSubscribed?: boolean;
  track?: Track | null;
}) {
  return {
    kind: LiveKitTrack.Kind.Video,
    source: options.source,
    trackSid: options.trackSid,
    isMuted: options.isMuted ?? false,
    isSubscribed: options.isSubscribed ?? true,
    track: options.track ?? createTrack(LiveKitTrack.Kind.Video),
  };
}

function createAudioPublication(options: {
  source: LiveKitTrack.Source;
  trackSid: string;
  track?: Track | null;
}) {
  return {
    kind: LiveKitTrack.Kind.Audio,
    source: options.source,
    trackSid: options.trackSid,
    track: options.track ?? createTrack(LiveKitTrack.Kind.Audio),
  };
}

function createParticipant(options: {
  identity: string;
  video?: Array<ReturnType<typeof createVideoPublication>>;
  audio?: Array<ReturnType<typeof createAudioPublication>>;
  isCameraEnabled?: boolean;
  isScreenShareEnabled?: boolean;
}): Participant {
  return {
    identity: options.identity,
    isCameraEnabled: options.isCameraEnabled ?? false,
    isScreenShareEnabled: options.isScreenShareEnabled ?? false,
    videoTrackPublications: new Map(
      (options.video ?? []).map((publication) => [
        publication.trackSid,
        publication,
      ]),
    ),
    audioTrackPublications: new Map(
      (options.audio ?? []).map((publication) => [
        publication.trackSid,
        publication,
      ]),
    ),
  } as unknown as Participant;
}

function createRoom(options: {
  local: Participant;
  remotes?: Participant[];
}): Room {
  return {
    localParticipant: options.local,
    remoteParticipants: new Map(
      (options.remotes ?? []).map((participant) => [
        participant.identity,
        participant,
      ]),
    ),
  } as unknown as Room;
}

function createSession(): VoiceSession {
  return {
    sessionId: "session-1",
    roomId: "!room:example.org",
    clientId: "client-1",
    liveKitServerUrl: "wss://livekit.example.org",
    isMuted: false,
    isDeafened: false,
    isPushToTalkEnabled: false,
    isPushToTalkActive: false,
    isTransmitting: true,
    e2eeRequired: false,
    e2eeEnabled: false,
    e2eeSetup: false,
    e2eeKeyId: null,
    e2eeAuthority: null,
    e2eeVerificationRequired: false,
    e2eeError: null,
    participants: [],
    participantUserIds: {},
    activeSpeakers: [],
    participantMuteStates: {},
    isCameraSharing: false,
    isCameraSharingPending: false,
    isScreenSharing: false,
    isScreenSharingPending: false,
    mediaError: null,
    videoPublications: [],
    videoTracks: [],
    audioTracks: [],
  };
}

describe("voice publications", () => {
  it("collects local and remote participant identities", () => {
    const room = createRoom({
      local: createParticipant({ identity: "local" }),
      remotes: [
        createParticipant({ identity: "remote-a" }),
        createParticipant({ identity: "" }),
        createParticipant({ identity: "remote-b" }),
      ],
    });

    expect(collectParticipants(room)).toEqual([
      "local",
      "remote-a",
      "remote-b",
    ]);
  });

  it("collects shareable video publications independently from subscription", () => {
    const room = createRoom({
      local: createParticipant({
        identity: "local",
        video: [
          createVideoPublication({
            source: LiveKitTrack.Source.Camera,
            trackSid: "camera",
            isSubscribed: false,
          }),
          createVideoPublication({
            source: LiveKitTrack.Source.Unknown,
            trackSid: "unknown",
          }),
          createVideoPublication({
            source: LiveKitTrack.Source.ScreenShare,
            trackSid: "muted-screen",
            isMuted: true,
          }),
        ],
      }),
    });

    expect(collectVideoPublications(room)).toEqual([
      {
        participantIdentity: "local",
        trackSid: "camera",
        source: LiveKitTrack.Source.Camera,
      },
    ]);
  });

  it("collects only subscribed shareable video tracks with video media", () => {
    const cameraTrack = createTrack(LiveKitTrack.Kind.Video);
    const room = createRoom({
      local: createParticipant({
        identity: "local",
        video: [
          createVideoPublication({
            source: LiveKitTrack.Source.Camera,
            trackSid: "camera",
            track: cameraTrack,
          }),
          createVideoPublication({
            source: LiveKitTrack.Source.ScreenShare,
            trackSid: "screen-unsubscribed",
            isSubscribed: false,
          }),
          createVideoPublication({
            source: LiveKitTrack.Source.ScreenShare,
            trackSid: "screen-audio-kind",
            track: createTrack(LiveKitTrack.Kind.Audio),
          }),
        ],
      }),
    });

    expect(collectVideoTracks(room)).toEqual([
      {
        participantIdentity: "local",
        trackSid: "camera",
        source: LiveKitTrack.Source.Camera,
        track: cameraTrack,
      },
    ]);
  });

  it("collects microphone and screen-share audio tracks", () => {
    const microphoneTrack = createTrack(LiveKitTrack.Kind.Audio);
    const screenAudioTrack = createTrack(LiveKitTrack.Kind.Audio);
    const room = createRoom({
      local: createParticipant({
        identity: "local",
        audio: [
          createAudioPublication({
            source: LiveKitTrack.Source.Microphone,
            trackSid: "microphone",
            track: microphoneTrack,
          }),
        ],
      }),
      remotes: [
        createParticipant({
          identity: "remote",
          audio: [
            createAudioPublication({
              source: LiveKitTrack.Source.ScreenShareAudio,
              trackSid: "screen-audio",
              track: screenAudioTrack,
            }),
            createAudioPublication({
              source: LiveKitTrack.Source.Unknown,
              trackSid: "unknown-audio",
            }),
          ],
        }),
      ],
    });

    expect(collectAudioTracks(room)).toEqual([
      {
        participantIdentity: "local",
        trackSid: "microphone",
        source: LiveKitTrack.Source.Microphone,
        track: microphoneTrack,
      },
      {
        participantIdentity: "remote",
        trackSid: "screen-audio",
        source: LiveKitTrack.Source.ScreenShareAudio,
        track: screenAudioTrack,
      },
    ]);
  });

  it("merges collected media state into the active session", () => {
    const room = createRoom({
      local: createParticipant({
        identity: "local",
        isCameraEnabled: true,
        isScreenShareEnabled: true,
        video: [
          createVideoPublication({
            source: LiveKitTrack.Source.Camera,
            trackSid: "camera",
          }),
        ],
      }),
    });

    const session = withMediaTrackState(createSession(), room);

    expect(session.isCameraSharing).toBe(true);
    expect(session.isScreenSharing).toBe(true);
    expect(session.videoPublications).toHaveLength(1);
    expect(session.videoTracks).toHaveLength(1);
  });

});
