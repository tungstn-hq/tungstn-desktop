import type { Room } from "livekit-client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { VoiceParticipantMediaRecovery } from "../e2ee/e2ee";
import { VoiceRemoteVideoWatchActions } from "./remote-video-watch-actions";
import type { VoiceJoinState, VoiceSession } from "../model/voice-types";

const publicationMocks = vi.hoisted(() => ({
  withMediaTrackState: vi.fn((session: VoiceSession) => ({
    ...session,
    participants: ["refreshed"],
  })),
}));

const remoteVideoWatchMocks = vi.hoisted(() => ({
  setRemoteVideoTrackWatchState: vi.fn(() => true),
}));

vi.mock("./publications", () => ({
  withMediaTrackState: publicationMocks.withMediaTrackState,
}));

vi.mock("./remote-video-watch", () => ({
  setRemoteVideoTrackWatchState:
    remoteVideoWatchMocks.setRemoteVideoTrackWatchState,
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
  let room: Room | null = { id: "room-1" } as unknown as Room;
  const mediaRecovery = {} as VoiceParticipantMediaRecovery;
  const setNativeRemoteVideoWatched = vi.fn(async () => undefined);
  const states: VoiceJoinState[] = [];
  const actions = new VoiceRemoteVideoWatchActions({
    mediaRecovery,
    getRoom: () => room,
    getJoinState: () => joinState,
    setJoinState: (nextState) => {
      joinState = nextState;
      states.push(nextState);
    },
    setNativeRemoteVideoWatched,
  });

  return {
    actions,
    get joinState() {
      return joinState;
    },
    mediaRecovery,
    room,
    setNativeRemoteVideoWatched,
    setRoom(nextRoom: Room | null) {
      room = nextRoom;
    },
    states,
  };
}

function successData(state: VoiceJoinState): VoiceSession {
  expect(state.status).toBe("success");
  return state.status === "success" ? state.data : voiceSession();
}

describe("voice remote video watch actions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    remoteVideoWatchMocks.setRemoteVideoTrackWatchState.mockReturnValue(true);
  });

  it("watches a remote video track and refreshes session media state", async () => {
    const harness = createHarness();

    await harness.actions.watchRemoteVideoTrack(
      "@alice:example.org:DEVICE",
      "TR_VIDEO",
    );

    expect(
      remoteVideoWatchMocks.setRemoteVideoTrackWatchState,
    ).toHaveBeenCalledWith({
      mediaRecovery: harness.mediaRecovery,
      room: harness.room,
      sessionId: "session-1",
      participantIdentity: "@alice:example.org:DEVICE",
      trackSid: "TR_VIDEO",
      watched: true,
      isDeafened: false,
    });
    expect(publicationMocks.withMediaTrackState).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "session-1" }),
      harness.room,
    );
    expect(successData(harness.joinState)).toMatchObject({
      participants: ["refreshed"],
    });
  });

  it("stops watching a remote video track and refreshes session media state", async () => {
    const harness = createHarness();

    await harness.actions.stopWatchingRemoteVideoTrack(
      "@alice:example.org:DEVICE",
      "TR_VIDEO",
    );

    expect(
      remoteVideoWatchMocks.setRemoteVideoTrackWatchState,
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        participantIdentity: "@alice:example.org:DEVICE",
        trackSid: "TR_VIDEO",
        watched: false,
      }),
    );
    expect(successData(harness.joinState)).toMatchObject({
      participants: ["refreshed"],
    });
  });

  it("does not refresh state when no remote publication was updated", async () => {
    const harness = createHarness();
    remoteVideoWatchMocks.setRemoteVideoTrackWatchState.mockReturnValueOnce(false);

    await harness.actions.watchRemoteVideoTrack(
      "@alice:example.org:DEVICE",
      "TR_VIDEO",
    );

    expect(publicationMocks.withMediaTrackState).not.toHaveBeenCalled();
    expect(harness.states).toHaveLength(0);
  });

  it("routes native watch intent to the Rust-owned LiveKit session", async () => {
    const harness = createHarness({
      status: "success",
      data: voiceSession({
        nativeMedia: {} as NonNullable<VoiceSession["nativeMedia"]>,
      }),
    });
    harness.setRoom(null);

    await harness.actions.watchRemoteVideoTrack(
      "@alice:example.org:DEVICE",
      "TR_AV1_SCREEN",
    );

    expect(harness.setNativeRemoteVideoWatched).toHaveBeenCalledWith(
      "session-1",
      "@alice:example.org:DEVICE",
      "TR_AV1_SCREEN",
      true,
    );
    expect(
      remoteVideoWatchMocks.setRemoteVideoTrackWatchState,
    ).not.toHaveBeenCalled();
  });

  it("forwards deafened state and suppressed stream keys during browser unwatch", async () => {
    const suppressed = new Set(["!voice:example.org:@alice:example.org:DEVICE:TR_VIDEO"]);
    let joinState: VoiceJoinState = {
      status: "success",
      data: voiceSession({ isDeafened: true }),
    };
    const room = { id: "room-1" } as unknown as Room;
    const mediaRecovery = {} as VoiceParticipantMediaRecovery;
    const actions = new VoiceRemoteVideoWatchActions({
      mediaRecovery,
      getRoom: () => room,
      getJoinState: () => joinState,
      setJoinState: (nextState) => {
        joinState = nextState;
      },
      getSuppressedStreamKeys: () => suppressed,
      setNativeRemoteVideoWatched: vi.fn(async () => undefined),
    });

    await actions.stopWatchingRemoteVideoTrack(
      "@alice:example.org:DEVICE",
      "TR_VIDEO",
    );

    expect(
      remoteVideoWatchMocks.setRemoteVideoTrackWatchState,
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        watched: false,
        isDeafened: true,
      }),
    );
    expect(publicationMocks.withMediaTrackState).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "session-1" }),
      room,
      suppressed,
    );
  });

  it("ignores watch changes outside an active room session", async () => {
    const harness = createHarness({ status: "uninitialized" });

    await harness.actions.watchRemoteVideoTrack(
      "@alice:example.org:DEVICE",
      "TR_VIDEO",
    );

    expect(
      remoteVideoWatchMocks.setRemoteVideoTrackWatchState,
    ).not.toHaveBeenCalled();
    expect(harness.states).toHaveLength(0);
  });
});
