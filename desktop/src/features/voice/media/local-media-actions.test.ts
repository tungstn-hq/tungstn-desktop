import type { Room } from "livekit-client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SOURCE_AUDIO_UNAVAILABLE_MESSAGE } from "./local-media";
import { VoiceLocalMediaActions } from "./local-media-actions";
import type { VoiceMediaPreferences } from "./publish-options";
import type {
  ScreenShareOptions,
  VoiceJoinState,
  VoiceSession,
} from "../model/voice-types";

const publicationMocks = vi.hoisted(() => ({
  withMediaTrackState: vi.fn((session: VoiceSession) => ({
    ...session,
    participants: ["local"],
  })),
}));

vi.mock("./publications", () => ({
  withMediaTrackState: publicationMocks.withMediaTrackState,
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

function mediaPreferences(): VoiceMediaPreferences {
  return {
    noiseSuppression: true,
    bitrate: 2_500_000,
    framerate: 30,
    codecPreference: "vp8",
    codec: "vp8",
    codecPlan: {
      codec: "vp8",
      powerEfficient: false,
      codecPreferences: [],
    },
    resolution: "720p",
    videoAdaptation: "auto",
  };
}

function createLocalMedia() {
  return {
    setCameraSharing: vi.fn(async () => undefined),
    setScreenSharing: vi.fn(async () => ({ sourceAudioUnavailable: false })),
    restartPublishedMediaWithPreferences: vi.fn(async () => undefined),
  };
}

function createHarness(options: {
  session?: VoiceSession;
  room?: Room | null;
  readMediaPreferences?: (clientId: string) => Promise<VoiceMediaPreferences>;
} = {}) {
  const initialRoom = options.room ?? ({ id: "room-1" } as unknown as Room);
  let room: Room | null = initialRoom;
  let joinState: VoiceJoinState = {
    status: "success",
    data: options.session ?? voiceSession(),
  };
  const states: VoiceJoinState[] = [];
  const localMedia = createLocalMedia();
  const preferences = mediaPreferences();
  const readMediaPreferences =
    options.readMediaPreferences ?? vi.fn(async () => preferences);
  const isMicrophoneEnabled = vi.fn(() => true);
  const startNativeScreenShare = vi.fn(async (): Promise<void> => undefined);
  const stopNativeScreenShare = vi.fn(async () => undefined);
  const actions = new VoiceLocalMediaActions({
    localMedia,
    getRoom: () => room,
    getJoinState: () => joinState,
    setJoinState: (nextState) => {
      joinState = nextState;
      states.push(nextState);
    },
    readMediaPreferences,
    isMicrophoneEnabled,
    usesNativeScreenShare: (session) => Boolean(session.nativeMedia),
    startNativeScreenShare,
    stopNativeScreenShare,
  });

  return {
    actions,
    get joinState() {
      return joinState;
    },
    localMedia,
    preferences,
    readMediaPreferences,
    startNativeScreenShare,
    stopNativeScreenShare,
    room: initialRoom,
    setRoom(nextRoom: Room | null) {
      room = nextRoom;
    },
    setJoinState(next: VoiceJoinState) { joinState = next; },
    states,
  };
}

function successData(state: VoiceJoinState): VoiceSession {
  expect(state.status).toBe("success");
  return state.status === "success" ? state.data : voiceSession();
}

function stateAt(states: VoiceJoinState[], index: number): VoiceJoinState {
  const state = states[index];
  expect(state).toBeDefined();
  return state ?? { status: "uninitialized" };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

describe("voice local media actions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("wraps camera sharing with pending state and refreshed media tracks", async () => {
    const harness = createHarness();

    await harness.actions.setCameraSharing(true);

    expect(successData(stateAt(harness.states, 0))).toMatchObject({
      isCameraSharingPending: true,
      mediaError: null,
    });
    expect(harness.localMedia.setCameraSharing).toHaveBeenCalledWith(true, {
      room: harness.room,
      preferences: harness.preferences,
      session: expect.objectContaining({ sessionId: "session-1" }),
    });
    expect(publicationMocks.withMediaTrackState).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "session-1" }),
      harness.room,
    );
    expect(successData(harness.joinState)).toMatchObject({
      isCameraSharingPending: false,
      mediaError: null,
      participants: ["local"],
    });
  });

  it("records camera sharing failures on the active session", async () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const harness = createHarness();
    harness.localMedia.setCameraSharing.mockRejectedValueOnce(
      new Error("camera denied"),
    );

    try {
      await harness.actions.setCameraSharing(true);

      expect(consoleError).toHaveBeenCalledWith("[voice] camera:failure", {
        error: "camera denied",
      });
      expect(successData(harness.joinState)).toMatchObject({
        isCameraSharingPending: false,
        mediaError: "camera denied",
      });
      expect(publicationMocks.withMediaTrackState).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });

  it("reports unavailable source audio after screen sharing succeeds", async () => {
    const harness = createHarness();
    const screenOptions: ScreenShareOptions = { audioMode: "system" };
    harness.localMedia.setScreenSharing.mockResolvedValueOnce({
      sourceAudioUnavailable: true,
    });

    await harness.actions.setScreenSharing(true, screenOptions);

    expect(successData(stateAt(harness.states, 0))).toMatchObject({
      isScreenSharingPending: true,
      mediaError: null,
    });
    expect(harness.localMedia.setScreenSharing).toHaveBeenCalledWith(
      true,
      screenOptions,
      {
        room: harness.room,
        preferences: harness.preferences,
        session: expect.objectContaining({ sessionId: "session-1" }),
      },
    );
    expect(successData(harness.joinState)).toMatchObject({
      isScreenSharingPending: false,
      mediaError: SOURCE_AUDIO_UNAVAILABLE_MESSAGE,
    });
  });

  it("starts native screen sharing without a browser LiveKit room", async () => {
    const harness = createHarness({
      session: voiceSession({
        nativeMedia: {} as NonNullable<VoiceSession["nativeMedia"]>,
      }),
    });
    harness.setRoom(null);

    await harness.actions.setScreenSharing(true, {
      audioMode: "application",
      applicationAudioStreamId: "pipewire-source-1",
    });

    expect(harness.startNativeScreenShare).toHaveBeenCalledWith(
      "session-1",
      harness.preferences,
      "pipewire-source-1",
      undefined,
    );
    expect(harness.localMedia.setScreenSharing).not.toHaveBeenCalled();
    expect(successData(harness.joinState)).toMatchObject({
      isScreenSharing: true,
      isScreenSharingPending: false,
      mediaError: null,
    });
  });

  it("does not resolve a missing browser room as successful publication", async () => {
    const harness = createHarness();
    harness.setRoom(null);
    await expect(harness.actions.setScreenSharing(true)).rejects.toThrow(/session is unavailable/);
    expect(harness.localMedia.setScreenSharing).not.toHaveBeenCalled();
  });

  it("propagates native startup errors to the dialog while clearing pending state", async () => {
    const harness = createHarness({ session: voiceSession({ nativeMedia: {} as NonNullable<VoiceSession["nativeMedia"]> }) });
    harness.startNativeScreenShare.mockRejectedValueOnce(new Error("Screen recording permission denied"));
    await expect(harness.actions.setScreenSharing(true, { nativeSourceReference: "selected-window" })).rejects.toThrow(/permission denied/);
    expect(harness.startNativeScreenShare).toHaveBeenCalledWith("session-1", harness.preferences, undefined, "selected-window");
    expect(successData(harness.joinState)).toMatchObject({ isScreenSharing: false, isScreenSharingPending: false, mediaError: "Screen recording permission denied" });
  });

  it("clears pending state without setting a room error when the user cancels the system picker", async () => {
    const harness = createHarness({ session: voiceSession({ nativeMedia: {} as NonNullable<VoiceSession["nativeMedia"]> }) });
    harness.startNativeScreenShare.mockRejectedValueOnce(new Error("native screen-share operation failed: Screen selection was cancelled."));
    await expect(harness.actions.setScreenSharing(true, { audioMode: "none" })).rejects.toThrow(/Screen selection was cancelled/);
    expect(successData(harness.joinState)).toMatchObject({ isScreenSharing: false, isScreenSharingPending: false, mediaError: null });
  });

  it("allows replace=true to switch an active native screen share without pre-stopping and keeps stream alive on cancel", async () => {
    const harness = createHarness({
      session: voiceSession({
        isScreenSharing: true,
        nativeMedia: {} as NonNullable<VoiceSession["nativeMedia"]>,
      }),
    });

    // Cancelling switch keeps isScreenSharing: true and mediaError: null.
    harness.startNativeScreenShare.mockRejectedValueOnce(new Error("Screen selection was cancelled."));
    await expect(
      harness.actions.setScreenSharing(true, { audioMode: "none", replace: true }),
    ).rejects.toThrow(/Screen selection was cancelled/);
    expect(harness.stopNativeScreenShare).not.toHaveBeenCalled();
    expect(successData(harness.joinState)).toMatchObject({
      isScreenSharing: true,
      isScreenSharingPending: false,
      mediaError: null,
    });

    // Successful switch resolves without calling stopNativeScreenShare from renderer.
    harness.startNativeScreenShare.mockResolvedValueOnce(undefined);
    await harness.actions.setScreenSharing(true, { audioMode: "none", replace: true });
    expect(harness.stopNativeScreenShare).not.toHaveBeenCalled();
    expect(successData(harness.joinState)).toMatchObject({
      isScreenSharing: true,
      isScreenSharingPending: false,
      mediaError: null,
    });
  });

  it("clears screen-share state and local screen-share publications when stopped from the Windows picker", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const harness = createHarness({
        session: voiceSession({
          isScreenSharing: true,
          nativeMedia: {
            participants: [{ identity: "@alice:example.org:DEV1", local: true }],
          } as unknown as NonNullable<VoiceSession["nativeMedia"]>,
          videoPublications: [
            { participantIdentity: "@alice:example.org:DEV1", trackSid: "local-screen", source: "screen_share" as never },
            { participantIdentity: "@bob:example.org:DEV2", trackSid: "remote-screen", source: "screen_share" as never },
          ],
          videoTracks: [
            { participantIdentity: "@alice:example.org:DEV1", trackSid: "local-screen", source: "screen_share" as never, frameSourceId: "local-1", local: true, native: true },
            { participantIdentity: "@bob:example.org:DEV2", trackSid: "remote-screen", source: "screen_share" as never, frameSourceId: "remote-1", local: false, native: true },
          ],
        }),
      });
      harness.startNativeScreenShare.mockRejectedValueOnce(new Error("Screen sharing was stopped."));

      await expect(
        harness.actions.setScreenSharing(true, { audioMode: "none", replace: true }),
      ).rejects.toThrow(/Screen sharing was stopped/);

      expect(consoleError).not.toHaveBeenCalled();
      expect(successData(harness.joinState)).toMatchObject({
        isScreenSharing: false,
        isScreenSharingPending: false,
        mediaError: null,
        videoPublications: [
          { participantIdentity: "@bob:example.org:DEV2", trackSid: "remote-screen", source: "screen_share" },
        ],
        videoTracks: [
          { participantIdentity: "@bob:example.org:DEV2", trackSid: "remote-screen", source: "screen_share", frameSourceId: "remote-1", local: false, native: true },
        ],
      });
    } finally {
      consoleError.mockRestore();
    }
  });

  it("cancels an in-flight native start and rejects its late completion", async () => {
    const harness = createHarness({ session: voiceSession({ nativeMedia: {} as NonNullable<VoiceSession["nativeMedia"]> }) });
    const completion = deferred<void>();
    harness.startNativeScreenShare.mockReturnValueOnce(completion.promise);
    const start = harness.actions.setScreenSharing(true);
    const rejected = expect(start).rejects.toThrow(/cancelled/);
    await vi.waitFor(() => expect(harness.startNativeScreenShare).toHaveBeenCalledOnce());
    await expect(harness.actions.setScreenSharing(true)).rejects.toThrow(/already starting/);
    await harness.actions.setScreenSharing(false);
    completion.resolve();
    await rejected;
    expect(harness.stopNativeScreenShare).toHaveBeenCalledOnce();
    expect(successData(harness.joinState)).toMatchObject({ isScreenSharing: false, isScreenSharingPending: false });
  });

  it("does not start capture after cancellation while preferences are loading", async () => {
    const preferences = deferred<VoiceMediaPreferences>();
    const harness = createHarness({ session: voiceSession({ nativeMedia: {} as NonNullable<VoiceSession["nativeMedia"]> }), readMediaPreferences: () => preferences.promise });
    const rejected = expect(harness.actions.setScreenSharing(true)).rejects.toThrow(/cancelled/);
    await harness.actions.setScreenSharing(false);
    preferences.resolve(mediaPreferences());
    await rejected;
    expect(harness.startNativeScreenShare).not.toHaveBeenCalled();
  });

  it("never writes a late native start failure into a different session", async () => {
    const harness = createHarness({ session: voiceSession({ nativeMedia: {} as NonNullable<VoiceSession["nativeMedia"]> }) });
    const completion = deferred<void>();
    harness.startNativeScreenShare.mockReturnValueOnce(completion.promise);
    const rejected = expect(harness.actions.setScreenSharing(true)).rejects.toThrow("source closed");
    await vi.waitFor(() => expect(harness.startNativeScreenShare).toHaveBeenCalledOnce());
    harness.setJoinState({ status: "success", data: voiceSession({ sessionId: "replacement" }) });
    completion.reject(new Error("source closed"));
    await rejected;
    expect(successData(harness.joinState)).toMatchObject({ sessionId: "replacement", mediaError: null, isScreenSharing: false });
  });

  it("aborts the active native start through its dialog signal", async () => {
    const harness = createHarness({ session: voiceSession({ nativeMedia: {} as NonNullable<VoiceSession["nativeMedia"]> }) });
    const completion = deferred<void>();
    const controller = new AbortController();
    harness.startNativeScreenShare.mockReturnValueOnce(completion.promise);
    const rejected = expect(harness.actions.setScreenSharing(true, { signal: controller.signal })).rejects.toThrow(/cancelled/);
    await vi.waitFor(() => expect(harness.startNativeScreenShare).toHaveBeenCalledOnce());

    controller.abort();
    await vi.waitFor(() => expect(harness.stopNativeScreenShare).toHaveBeenCalledExactlyOnceWith("session-1"));
    completion.resolve();
    await rejected;
    expect(successData(harness.joinState)).toMatchObject({ isScreenSharing: false, isScreenSharingPending: false });
  });

  it("removes the dialog abort listener once publication is ready", async () => {
    const harness = createHarness({ session: voiceSession({ nativeMedia: {} as NonNullable<VoiceSession["nativeMedia"]> }) });
    const controller = new AbortController();
    await harness.actions.setScreenSharing(true, { signal: controller.signal });

    controller.abort();
    expect(harness.stopNativeScreenShare).not.toHaveBeenCalled();
    expect(successData(harness.joinState).isScreenSharing).toBe(true);
  });

  it("propagates a failed stop to a source-switch transaction", async () => {
    const harness = createHarness({ session: voiceSession({ isScreenSharing: true, nativeMedia: {} as NonNullable<VoiceSession["nativeMedia"]> }) });
    harness.stopNativeScreenShare.mockRejectedValueOnce(new Error("worker stop failed"));
    await expect(harness.actions.setScreenSharing(false, { signal: new AbortController().signal })).rejects.toThrow("worker stop failed");
    expect(successData(harness.joinState)).toMatchObject({ isScreenSharing: true, isScreenSharingPending: false, mediaError: "worker stop failed" });
  });

  it("stops native screen sharing without touching room voice", async () => {
    const harness = createHarness({
      session: voiceSession({
        isScreenSharing: true,
        nativeMedia: {} as NonNullable<VoiceSession["nativeMedia"]>,
      }),
    });
    harness.setRoom(null);

    await harness.actions.setScreenSharing(false);

    expect(harness.stopNativeScreenShare).toHaveBeenCalledWith("session-1");
    expect(harness.localMedia.setScreenSharing).not.toHaveBeenCalled();
    expect(successData(harness.joinState)).toMatchObject({
      isScreenSharing: false,
      isScreenSharingPending: false,
    });
  });

  it("restarts active published media after media preferences change", async () => {
    const session = voiceSession({
      isCameraSharing: true,
      isScreenSharing: true,
    });
    const harness = createHarness({ session });

    await harness.actions.restartActiveLocalMediaWithPreferences();

    expect(successData(stateAt(harness.states, 0))).toMatchObject({
      isCameraSharingPending: true,
      isScreenSharingPending: true,
      mediaError: null,
    });
    expect(
      harness.localMedia.restartPublishedMediaWithPreferences,
    ).toHaveBeenCalledWith({
      room: harness.room,
      preferences: harness.preferences,
      session,
      microphoneEnabled: true,
    });
    expect(successData(harness.joinState)).toMatchObject({
      isCameraSharingPending: false,
      isScreenSharingPending: false,
      mediaError: null,
    });
  });
});
