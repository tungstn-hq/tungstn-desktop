import type { Room } from "livekit-client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createVoiceConnectionStatsCollector } from "./connection-stats-collector";
import type { VoiceSession } from "../model/voice-types";

const sessionMocks = vi.hoisted(() => ({
  getLiveKitAudioPacketLossPercent: vi.fn(async () => 2.5),
  getLiveKitSignalLatencyMs: vi.fn(() => 42),
}));

vi.mock("./session", () => ({
  getLiveKitAudioPacketLossPercent:
    sessionMocks.getLiveKitAudioPacketLossPercent,
  getLiveKitSignalLatencyMs: sessionMocks.getLiveKitSignalLatencyMs,
}));

function voiceSession(overrides: Partial<VoiceSession> = {}): VoiceSession {
  return {
    sessionId: "session-1",
    roomId: "!voice:example.org",
    clientId: "client-1",
    liveKitServerUrl: "wss://livekit.example.org",
    isMuted: false,
    isDeafened: false,
    isPushToTalkEnabled: false,
    isPushToTalkActive: false,
    isTransmitting: false,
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
    ...overrides,
  };
}

describe("voice connection stats collector", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionMocks.getLiveKitAudioPacketLossPercent.mockResolvedValue(2.5);
    sessionMocks.getLiveKitSignalLatencyMs.mockReturnValue(42);
  });

  it("uses the browser adapter for renderer-owned sessions", async () => {
    const room = { id: "room-1" } as unknown as Room;
    const getNativeStats = vi.fn();
    const collector = createVoiceConnectionStatsCollector({
      getBrowserRoom: () => room,
      getNativeStats,
    });
    const session = voiceSession();

    await expect(collector.collect(session)).resolves.toEqual({
      sessionId: "session-1",
      latencyMs: 42,
      packetLossPercent: 2.5,
    });
    expect(sessionMocks.getLiveKitSignalLatencyMs).toHaveBeenCalledWith(room);
    expect(sessionMocks.getLiveKitAudioPacketLossPercent).toHaveBeenCalledWith(
      session,
    );
    expect(getNativeStats).not.toHaveBeenCalled();
  });

  it("maps the native IPC response for Rust-owned sessions", async () => {
    const getBrowserRoom = vi.fn();
    const getNativeStats = vi.fn(async () => ({
      session_id: "session-1",
      latency_ms: 31,
      packet_loss_percent: 0.75,
    }));
    const collector = createVoiceConnectionStatsCollector({
      getBrowserRoom,
      getNativeStats,
    });
    const session = voiceSession({
      nativeMedia: {} as VoiceSession["nativeMedia"],
    });

    await expect(collector.collect(session)).resolves.toEqual({
      sessionId: "session-1",
      latencyMs: 31,
      packetLossPercent: 0.75,
    });
    expect(getNativeStats).toHaveBeenCalledWith("session-1");
    expect(getBrowserRoom).not.toHaveBeenCalled();
  });

  it("rejects a native response for another session", async () => {
    const collector = createVoiceConnectionStatsCollector({
      getBrowserRoom: vi.fn(),
      getNativeStats: vi.fn(async () => ({
        session_id: "session-2",
        latency_ms: null,
        packet_loss_percent: null,
      })),
    });

    await expect(
      collector.collect(
        voiceSession({ nativeMedia: {} as VoiceSession["nativeMedia"] }),
      ),
    ).rejects.toThrow("another session");
  });
});
