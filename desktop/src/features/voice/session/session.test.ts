import type { Room } from "livekit-client";
import type { VoipE2eeStatus, VoipMediaSessionSnapshot } from "@/core/types";
import { describe, expect, it, vi } from "vitest";
import {
  applyNativeMediaSnapshot,
  collectAudioPacketStats,
  createNativeVoiceSessionSnapshot,
  createVoiceSessionSnapshot,
  getLiveKitAudioPacketLossPercent,
  getLiveKitSignalLatencyMs,
} from "./session";
import type { VoiceSession } from "../model/voice-types";

type StatsInput = Partial<RTCStats> & Record<string, unknown>;

function statsReport(entries: Array<[string, StatsInput]>): RTCStatsReport {
  return new Map(
    entries.map(([id, stats]) => [
      id,
      {
        id,
        timestamp: 1,
        ...stats,
      },
    ]),
  ) as unknown as RTCStatsReport;
}

function sessionWithAudioReports(
  reports: Array<RTCStatsReport | undefined>,
): VoiceSession {
  return {
    audioTracks: reports.map((report, index) => ({
      participantIdentity: `participant-${index}`,
      trackSid: `audio-${index}`,
      source: "microphone",
      track: {
        getRTCStatsReport: vi.fn(async () => report),
      },
    })),
  } as unknown as VoiceSession;
}

function e2eeStatus(overrides: Partial<VoipE2eeStatus> = {}): VoipE2eeStatus {
  return {
    client_id: "client-1",
    room_id: "!voice:example.org",
    session_id: "session-1",
    enabled: true,
    has_setup: true,
    e2ee_required: true,
    verification_required: false,
    key_id: "key-1",
    key_index: 0,
    authority: { user_id: "@me:example.org", device_id: "DEVICE" },
    error_message: null,
    ...overrides,
  };
}

function roomSnapshot(): Room {
  return {
    engine: { client: { rtt: 24.4 } },
    hasE2EESetup: true,
    isE2EEEnabled: true,
    localParticipant: {
      identity: "@me:example.org",
      isCameraEnabled: true,
      isScreenShareEnabled: false,
      videoTrackPublications: new Map(),
      audioTrackPublications: new Map(),
    },
    remoteParticipants: new Map([
      [
        "@alice:example.org",
        {
          identity: "@alice:example.org",
          videoTrackPublications: new Map(),
          audioTrackPublications: new Map(),
        },
      ],
    ]),
  } as unknown as Room;
}

function nativeMediaSnapshot(): VoipMediaSessionSnapshot {
  const participantDefaults = {
    connection_quality: "excellent" as const,
    encrypted: true,
    name: "Participant",
    speaking: false,
    state: "active" as const,
  };
  return {
    audio: {
      deafened: false,
      input_device_id: null,
      microphone_muted: false,
      output_device_id: null,
      processing: {
        automatic_gain_control: true,
        echo_cancellation: true,
        noise_suppression: true,
      },
    },
    audio_devices: [],
    generation: 1,
    lifecycle: "joined",
    participants: [
      {
        ...participantDefaults,
        id: "local-id",
        identity: "@me:example.org",
        local: true,
        publications: [{
          encrypted: true,
          id: "local-camera",
          kind: "video",
          mime_type: "video/AV1",
          muted: false,
          name: "camera",
          source: "camera",
          subscription: "local",
        }],
      },
      {
        ...participantDefaults,
        id: "alice-id",
        identity: "@alice:example.org",
        local: false,
        publications: [
          {
            encrypted: true,
            id: "alice-screen",
            kind: "video",
            mime_type: "video/AV1",
            muted: false,
            name: "screen",
            source: "screen_share",
            subscription: "subscribed",
          },
          {
            encrypted: true,
            id: "alice-camera",
            kind: "video",
            mime_type: "video/AV1",
            muted: false,
            name: "camera",
            source: "camera",
            subscription: "desired",
          },
        ],
      },
    ],
    revision: 1,
    screen_share: null,
    session_id: "session-1",
  };
}

describe("voice session LiveKit stats", () => {
  it("rounds positive LiveKit signal latency", () => {
    expect(
      getLiveKitSignalLatencyMs({
        engine: { client: { rtt: 42.6 } },
      } as unknown as Room),
    ).toBe(43);
    expect(getLiveKitSignalLatencyMs(null)).toBeNull();
    expect(
      getLiveKitSignalLatencyMs({
        engine: { client: { rtt: 0 } },
      } as unknown as Room),
    ).toBeNull();
  });

  it("collects packet-loss stats from inbound and outbound audio RTP reports", () => {
    expect(
      collectAudioPacketStats(
        statsReport([
          [
            "inbound-audio",
            {
              type: "inbound-rtp",
              kind: "audio",
              packetsLost: 2,
              packetsReceived: 98,
            },
          ],
          [
            "outbound-audio",
            {
              type: "outbound-rtp",
              kind: "audio",
              packetsLost: 1,
              packetsSent: 50,
            },
          ],
          [
            "outbound-paired",
            {
              type: "outbound-rtp",
              kind: "audio",
              packetsSent: 200,
              remoteId: "remote-inbound-audio",
            },
          ],
          [
            "remote-inbound-audio",
            {
              type: "remote-inbound-rtp",
              packetsLost: 4,
            },
          ],
          [
            "video",
            {
              type: "inbound-rtp",
              kind: "video",
              packetsLost: 99,
              packetsReceived: 1,
            },
          ],
        ]),
      ),
    ).toEqual({
      packetsLost: 7,
      packetsTotal: 350,
    });
  });

  it("calculates audio packet-loss percent across audio tracks", async () => {
    await expect(
      getLiveKitAudioPacketLossPercent(
        sessionWithAudioReports([
          statsReport([
            [
              "remote-inbound-audio",
              {
                type: "remote-inbound-rtp",
                packetsLost: 4,
                packetsReceived: 196,
              },
            ],
          ]),
          undefined,
        ]),
      ),
    ).resolves.toBe(2);
  });

  it("creates the initial voice session snapshot from a LiveKit room", () => {
    expect(
      createVoiceSessionSnapshot({
        room: roomSnapshot(),
        sessionId: "session-1",
        roomId: "!voice:example.org",
        clientId: "client-1",
        liveKitServerUrl: "wss://livekit.example.org",
        e2eeStatus: e2eeStatus(),
        participantMemberships: [{
          user_id: "@alice:example.org",
          device_id: "DEVICE",
          member_id: "member-1",
          participant_identity_hints: ["@alice:example.org"],
        }],
        mediaError: "microphone unavailable",
      }),
    ).toMatchObject({
      sessionId: "session-1",
      roomId: "!voice:example.org",
      clientId: "client-1",
      liveKitServerUrl: "wss://livekit.example.org",
      isDeafened: false,
      e2eeRequired: true,
      e2eeEnabled: true,
      e2eeSetup: true,
      e2eeKeyId: "key-1",
      e2eeAuthority: { user_id: "@me:example.org", device_id: "DEVICE" },
      e2eeVerificationRequired: false,
      e2eeError: null,
      participants: ["@me:example.org", "@alice:example.org"],
      participantUserIds: {
        "@alice:example.org": "@alice:example.org",
      },
      activeSpeakers: [],
      participantMuteStates: {},
      isCameraSharing: true,
      isCameraSharingPending: false,
      isScreenSharing: false,
      isScreenSharingPending: false,
      mediaError: "microphone unavailable",
      videoPublications: [],
      videoTracks: [],
      audioTracks: [],
    });
  });

  it("exposes only subscribed remote native video tracks to the renderer", () => {
    const snapshot = createNativeVoiceSessionSnapshot({
      media: nativeMediaSnapshot(),
      sessionId: "session-1",
      roomId: "!voice:example.org",
      clientId: "client-1",
      liveKitServerUrl: "wss://livekit.example.org",
      e2eeStatus: e2eeStatus(),
      participantMemberships: [],
    });

    expect(snapshot.liveKitServerUrl).toBe("wss://livekit.example.org");
    expect(snapshot.videoPublications).toHaveLength(3);
    expect(snapshot.videoTracks).toEqual([{
      frameSourceId: "alice-screen",
      local: false,
      native: true,
      participantIdentity: "@alice:example.org",
      trackSid: "alice-screen",
      source: "screen_share",
    }]);
  });

  it("omits muted native video publications from session videoPublications", () => {
    const media = nativeMediaSnapshot();
    const aliceCamera = media.participants[1]?.publications.find(
      (publication) => publication.id === "alice-camera",
    );
    if (!aliceCamera) throw new Error("expected alice camera publication");
    aliceCamera.muted = true;

    const snapshot = createNativeVoiceSessionSnapshot({
      media,
      sessionId: "session-1",
      roomId: "!voice:example.org",
      clientId: "client-1",
      liveKitServerUrl: "wss://livekit.example.org",
      e2eeStatus: e2eeStatus(),
      participantMemberships: [],
    });

    expect(snapshot.videoPublications.map((entry) => entry.trackSid)).toEqual([
      "local-camera",
      "alice-screen",
    ]);

    const nextMedia = structuredClone(media);
    const aliceScreen = nextMedia.participants[1]?.publications.find(
      (publication) => publication.id === "alice-screen",
    );
    if (!aliceScreen) throw new Error("expected alice screen publication");
    aliceScreen.muted = true;
    nextMedia.revision += 1;

    const updated = applyNativeMediaSnapshot(snapshot as VoiceSession, nextMedia);
    expect(updated.videoPublications.map((entry) => entry.trackSid)).toEqual([
      "local-camera",
    ]);
  });

  it("exposes the active local native screen share for self-preview", () => {
    const media = nativeMediaSnapshot();
    media.participants[0]?.publications.push({
      encrypted: true,
      id: "local-screen",
      kind: "video",
      mime_type: "video/AV1",
      muted: false,
      name: "screen",
      source: "screen_share",
      subscription: "local",
    });

    const snapshot = createNativeVoiceSessionSnapshot({
      media,
      sessionId: "session-1",
      roomId: "!voice:example.org",
      clientId: "client-1",
      liveKitServerUrl: "wss://livekit.example.org",
      e2eeStatus: e2eeStatus(),
      participantMemberships: [],
    });

    expect(snapshot.videoTracks).toContainEqual({
      frameSourceId: "screen",
      local: true,
      native: true,
      participantIdentity: "@me:example.org",
      trackSid: "local-screen",
      source: "screen_share",
    });
  });

  it("keeps the local preview frame source stable when LiveKit rotates its SID", () => {
    const media = nativeMediaSnapshot();
    media.participants[0]?.publications.push({
      encrypted: true,
      id: "local-screen-before-reconnect",
      kind: "video",
      mime_type: "video/AV1",
      muted: false,
      name: "screen_share",
      source: "screen_share",
      subscription: "local",
    });
    const session = createNativeVoiceSessionSnapshot({
      media,
      sessionId: "session-1",
      roomId: "!voice:example.org",
      clientId: "client-1",
      liveKitServerUrl: "wss://livekit.example.org",
      e2eeStatus: e2eeStatus(),
      participantMemberships: [],
    }) as VoiceSession;
    const nextMedia = structuredClone(media);
    const screenShare = nextMedia.participants[0]?.publications.find(
      (publication) => publication.source === "screen_share",
    );
    if (!screenShare) throw new Error("expected local screen-share publication");
    screenShare.id = "local-screen-after-reconnect";
    nextMedia.revision += 1;

    const updated = applyNativeMediaSnapshot(session, nextMedia);
    const before = session.videoTracks.find((track) => track.source === "screen_share");
    const after = updated.videoTracks.find((track) => track.source === "screen_share");

    expect(before).toMatchObject({
      frameSourceId: "screen_share",
      trackSid: "local-screen-before-reconnect",
    });
    expect(after).toMatchObject({
      frameSourceId: "screen_share",
      trackSid: "local-screen-after-reconnect",
    });
  });

  it("retains unchanged native media projections across structural updates", () => {
    const media = nativeMediaSnapshot();
    const session = createNativeVoiceSessionSnapshot({
      media,
      sessionId: "session-1",
      roomId: "!voice:example.org",
      clientId: "client-1",
      liveKitServerUrl: "wss://livekit.example.org",
      e2eeStatus: e2eeStatus(),
      participantMemberships: [],
    }) as VoiceSession;
    const nextMedia = {
      ...media,
      revision: media.revision + 1,
      participants: media.participants.map((participant) => ({
        ...participant,
        speaking: participant.identity === "@alice:example.org",
        publications: participant.publications.map((publication) => ({
          ...publication,
        })),
      })),
    };

    const updated = applyNativeMediaSnapshot(session, nextMedia);

    expect(updated).not.toBe(session);
    expect(updated.nativeMedia).toBe(nextMedia);
    expect(updated.activeSpeakers).toBe(session.activeSpeakers);
    expect(updated.participants).toBe(session.participants);
    expect(updated.participantUserIds).toBe(session.participantUserIds);
    expect(updated.participantMuteStates).toBe(session.participantMuteStates);
    expect(updated.videoPublications).toBe(session.videoPublications);
    expect(updated.videoTracks).toBe(session.videoTracks);
    expect(updated.videoTracks[0]).toBe(session.videoTracks[0]);
    expect(updated.audioTracks).toBe(session.audioTracks);
  });
});
