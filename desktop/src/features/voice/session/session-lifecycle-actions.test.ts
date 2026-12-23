import type { Room } from "livekit-client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { VoiceSessionLifecycleActions } from "./session-lifecycle-actions";
import type { VoiceJoinState, VoiceSession } from "../model/voice-types";

const voipBridgeMocks = vi.hoisted(() => ({
  leaveCall: vi.fn(async () => undefined),
}));

const notificationMocks = vi.hoisted(() => ({
  playCommonSoundEvent: vi.fn(async () => undefined),
}));

const callRingingMocks = vi.hoisted(() => ({
  clearOutgoingRingForRoom: vi.fn(),
}));

const callLifecycleMocks = vi.hoisted(() => ({
  markRoomRecentlyLeft: vi.fn(),
}));

vi.mock("@/core/bridge/voip", () => ({
  leaveCall: voipBridgeMocks.leaveCall,
}));

vi.mock("@/features/notifications", () => ({
  playCommonSoundEvent: notificationMocks.playCommonSoundEvent,
}));

vi.mock("../calls/call-ringing", () => ({
  clearOutgoingRingForRoom: callRingingMocks.clearOutgoingRingForRoom,
}));

vi.mock("../calls/call-lifecycle", () => ({
  markRoomRecentlyLeft: callLifecycleMocks.markRoomRecentlyLeft,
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

function createHarness(
  initialState: VoiceJoinState = {
    status: "success",
    data: voiceSession(),
  },
) {
  let joinState = initialState;
  let disconnectJoinState: VoiceJoinState | null = null;
  const room = {
    disconnect: vi.fn(async () => {
      disconnectJoinState = joinState;
    }),
  } as unknown as Room;
  const worker = { terminate: vi.fn() } as unknown as Worker;
  const publishOutgoingCall = vi.fn();
  const detachActiveSession = vi.fn(() => ({ room, worker }));
  const releaseScreenShareInputAudio = vi.fn(async () => undefined);
  const states: VoiceJoinState[] = [];
  const actions = new VoiceSessionLifecycleActions({
    getJoinState: () => joinState,
    setJoinState: (nextState) => {
      joinState = nextState;
      states.push(nextState);
    },
    detachActiveSession,
    releaseScreenShareInputAudio,
    publishOutgoingCall,
  });

  return {
    actions,
    detachActiveSession,
    get disconnectJoinState() {
      return disconnectJoinState;
    },
    get joinState() {
      return joinState;
    },
    publishOutgoingCall,
    releaseScreenShareInputAudio,
    room,
    states,
    worker,
  };
}

describe("voice session lifecycle actions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    voipBridgeMocks.leaveCall.mockResolvedValue(undefined);
  });

  it("leaves the active call after clearing store state before disconnect", async () => {
    const harness = createHarness();

    await harness.actions.leaveCall();

    expect(callLifecycleMocks.markRoomRecentlyLeft).toHaveBeenCalledWith(
      "!voice:example.org",
    );
    expect(callRingingMocks.clearOutgoingRingForRoom).toHaveBeenCalledWith(
      "!voice:example.org",
      harness.publishOutgoingCall,
    );
    expect(harness.detachActiveSession).toHaveBeenCalledWith({
      resetMicrophone: "manual",
    });
    expect(harness.releaseScreenShareInputAudio).toHaveBeenCalledWith(
      harness.room,
    );
    expect(harness.room.disconnect).toHaveBeenCalledTimes(1);
    expect(harness.disconnectJoinState).toEqual({ status: "uninitialized" });
    expect(harness.worker.terminate).toHaveBeenCalledTimes(1);
    expect(voipBridgeMocks.leaveCall).toHaveBeenCalledWith("session-1");
    expect(notificationMocks.playCommonSoundEvent).toHaveBeenCalledWith(
      "voice-chat-leave",
    );
    expect(harness.joinState).toEqual({ status: "uninitialized" });
  });

  it("applies remote session-ended teardown without Matrix leave", async () => {
    const harness = createHarness();

    harness.actions.applySessionEnded("session-1");
    await Promise.resolve();
    await Promise.resolve();

    expect(callLifecycleMocks.markRoomRecentlyLeft).toHaveBeenCalledWith(
      "!voice:example.org",
    );
    expect(callRingingMocks.clearOutgoingRingForRoom).toHaveBeenCalledWith(
      "!voice:example.org",
      harness.publishOutgoingCall,
    );
    expect(harness.detachActiveSession).toHaveBeenCalledWith({
      resetMicrophone: "session",
    });
    expect(harness.releaseScreenShareInputAudio).toHaveBeenCalledWith(
      harness.room,
    );
    expect(harness.joinState).toEqual({ status: "uninitialized" });
    expect(harness.room.disconnect).toHaveBeenCalledTimes(1);
    expect(harness.worker.terminate).toHaveBeenCalledTimes(1);
    expect(voipBridgeMocks.leaveCall).not.toHaveBeenCalled();
  });

  it("ignores session-ended events that do not match the active session", () => {
    const harness = createHarness({
      status: "success",
      data: voiceSession({ sessionId: "session-2" }),
    });

    harness.actions.applySessionEnded("session-1");

    expect(harness.detachActiveSession).not.toHaveBeenCalled();
    expect(voipBridgeMocks.leaveCall).not.toHaveBeenCalled();
  });
});
