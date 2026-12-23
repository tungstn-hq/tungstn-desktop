import { beforeEach, describe, expect, it, vi } from "vitest";
import { VoiceConnectionStatsActions } from "./connection-stats-actions";
import type { VoiceConnectionStatsCollector } from "./connection-stats-collector";
import type {
  VoiceConnectionStatsSample,
  VoiceJoinState,
  VoiceSession,
} from "../model/voice-types";

vi.mock("../model/voice-debug", () => ({ logVoiceDebug: vi.fn() }));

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

function sample(
  overrides: Partial<VoiceConnectionStatsSample> = {},
): VoiceConnectionStatsSample {
  return {
    sessionId: "session-1",
    latencyMs: 42,
    packetLossPercent: 2.5,
    ...overrides,
  };
}

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  let reject: (reason?: unknown) => void = () => undefined;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
}

function createHarness(options: {
  activeSessionId?: string | null;
  connectionStats?: VoiceConnectionStatsSample | null;
  joinState?: VoiceJoinState;
  collector?: VoiceConnectionStatsCollector;
} = {}) {
  let activeSessionId = options.activeSessionId === undefined
    ? "session-1"
    : options.activeSessionId;
  let joinState: VoiceJoinState =
    options.joinState ?? { status: "success", data: voiceSession() };
  let connectionStats = options.connectionStats ?? null;
  const samples: VoiceConnectionStatsSample[] = [];
  const collector = options.collector ?? {
    collect: vi.fn(async () => sample()),
  };
  const actions = new VoiceConnectionStatsActions({
    collector,
    getActiveSessionId: () => activeSessionId,
    getConnectionStats: () => connectionStats,
    getJoinState: () => joinState,
    setConnectionStats: (nextStats) => {
      connectionStats = nextStats;
      samples.push(nextStats);
    },
  });

  return {
    actions,
    collector,
    get connectionStats() {
      return connectionStats;
    },
    get joinState() {
      return joinState;
    },
    samples,
    setActiveSessionId(sessionId: string | null) {
      activeSessionId = sessionId;
    },
    setJoinState(nextState: VoiceJoinState) {
      joinState = nextState;
    },
  };
}

describe("voice connection stats actions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("publishes stats without replacing structural join state", async () => {
    const harness = createHarness();
    const joinStateBefore = harness.joinState;

    await harness.actions.refreshVoiceConnectionStats();

    expect(harness.collector.collect).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "session-1" }),
    );
    expect(harness.connectionStats).toEqual(sample());
    expect(harness.joinState).toBe(joinStateBefore);
  });

  it("does not publish an unchanged sample", async () => {
    const harness = createHarness({ connectionStats: sample() });

    await harness.actions.refreshVoiceConnectionStats();

    expect(harness.samples).toHaveLength(0);
  });

  it("shares concurrent refreshes for the same session", async () => {
    const pending = deferred<VoiceConnectionStatsSample>();
    const collector = { collect: vi.fn(() => pending.promise) };
    const harness = createHarness({ collector });

    const first = harness.actions.refreshVoiceConnectionStats();
    const second = harness.actions.refreshVoiceConnectionStats();
    expect(collector.collect).toHaveBeenCalledTimes(1);

    pending.resolve(sample());
    await Promise.all([first, second]);

    expect(harness.samples).toEqual([sample()]);
  });

  it("preserves the last valid sample when collection fails", async () => {
    const collector = {
      collect: vi.fn(async () => {
        throw new Error("stats unavailable");
      }),
    };
    const harness = createHarness({ collector, connectionStats: sample() });

    await expect(
      harness.actions.refreshVoiceConnectionStats(),
    ).resolves.toBeUndefined();

    expect(harness.connectionStats).toEqual(sample());
    expect(harness.samples).toHaveLength(0);
  });

  it("ignores a completion after its session is no longer active", async () => {
    const pending = deferred<VoiceConnectionStatsSample>();
    const harness = createHarness({
      collector: { collect: vi.fn(() => pending.promise) },
    });

    const refresh = harness.actions.refreshVoiceConnectionStats();
    harness.setJoinState({
      status: "success",
      data: voiceSession({ sessionId: "session-2" }),
    });
    harness.setActiveSessionId("session-2");
    pending.resolve(sample());
    await refresh;

    expect(harness.samples).toHaveLength(0);
  });

  it("allows a new session to refresh while an old request is pending", async () => {
    const oldRequest = deferred<VoiceConnectionStatsSample>();
    const newRequest = deferred<VoiceConnectionStatsSample>();
    const collector = {
      collect: vi.fn((session: VoiceSession) =>
        session.sessionId === "session-1"
          ? oldRequest.promise
          : newRequest.promise),
    };
    const harness = createHarness({ collector });

    const oldRefresh = harness.actions.refreshVoiceConnectionStats();
    harness.setJoinState({
      status: "success",
      data: voiceSession({ sessionId: "session-2" }),
    });
    harness.setActiveSessionId("session-2");
    const newRefresh = harness.actions.refreshVoiceConnectionStats();
    newRequest.resolve(sample({ sessionId: "session-2", latencyMs: 18 }));
    await newRefresh;
    oldRequest.resolve(sample());
    await oldRefresh;

    expect(harness.connectionStats).toEqual(
      sample({ sessionId: "session-2", latencyMs: 18 }),
    );
    expect(collector.collect).toHaveBeenCalledTimes(2);
  });

  it("does nothing without an active connected session", async () => {
    const harness = createHarness({
      joinState: { status: "uninitialized" },
      activeSessionId: null,
    });

    await harness.actions.refreshVoiceConnectionStats();

    expect(harness.collector.collect).not.toHaveBeenCalled();
    expect(harness.samples).toHaveLength(0);
  });
});
