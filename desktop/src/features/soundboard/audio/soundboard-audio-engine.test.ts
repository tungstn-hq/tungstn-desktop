// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SOUNDBOARD_COMPAT_CHANNELS,
  SOUNDBOARD_COMPAT_MAX_FRAMES,
  SOUNDBOARD_COMPAT_SAMPLE_RATE,
  SOUNDBOARD_FADE_OUT_SECONDS,
  SOUNDBOARD_FADE_TARGET_GAIN,
  SOUNDBOARD_MAX_PLAYBACK_DURATION_SECONDS,
  SoundboardAudioEngine,
  computeDownwardLufsScale,
  encodeBytesToBase64,
  interleaveAudioBufferToStereoI16Bytes,
  soundboardDecodedCacheKey,
  type SoundboardAudioSource,
} from "./soundboard-audio-engine";

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

class FakeAudioParam {
  value = 0;
  cancelScheduledValues = vi.fn((_cancelTime: number) => this);
  setValueAtTime = vi.fn((value: number, _startTime: number) => {
    this.value = value;
    return this;
  });
  linearRampToValueAtTime = vi.fn((value: number, _endTime: number) => {
    this.value = value;
    return this;
  });
}

class FakeAudioBufferSourceNode {
  buffer: AudioBuffer | null = null;
  onended: (() => void) | null = null;
  connectedTo: unknown[] = [];
  disconnected = false;
  connect = vi.fn((destination: unknown) => {
    this.connectedTo.push(destination);
    return destination;
  });
  disconnect = vi.fn(() => {
    this.disconnected = true;
  });
  start = vi.fn((_when?: number) => undefined);
  stop = vi.fn((_when?: number) => undefined);
}

class FakeGainNode {
  gain = new FakeAudioParam();
  connectedTo: unknown[] = [];
  disconnected = false;
  connect = vi.fn((destination: unknown) => {
    this.connectedTo.push(destination);
    return destination;
  });
  disconnect = vi.fn(() => {
    this.disconnected = true;
  });
}

class FakeDynamicsCompressorNode {
  threshold = new FakeAudioParam();
  knee = new FakeAudioParam();
  ratio = new FakeAudioParam();
  attack = new FakeAudioParam();
  release = new FakeAudioParam();
  connectedTo: unknown[] = [];
  connect = vi.fn((destination: unknown) => {
    this.connectedTo.push(destination);
    return destination;
  });
}

class FakeAudioContext {
  state: AudioContextState = "running";
  currentTime = 10.0;
  destination = { kind: "destination" };
  sources: FakeAudioBufferSourceNode[] = [];
  gains: FakeGainNode[] = [];
  compressors: FakeDynamicsCompressorNode[] = [];
  resume = vi.fn(async () => {
    this.state = "running";
  });
  close = vi.fn(async () => {
    this.state = "closed";
  });
  setSinkId = vi.fn(async (_sinkId: string) => undefined);
  decodeAudioData: (arrayBuffer: ArrayBuffer) => Promise<AudioBuffer>;

  constructor(decoder: (arrayBuffer: ArrayBuffer) => Promise<AudioBuffer>) {
    this.decodeAudioData = vi.fn(decoder);
  }

  createBufferSource(): AudioBufferSourceNode {
    const node = new FakeAudioBufferSourceNode();
    this.sources.push(node);
    return node as unknown as AudioBufferSourceNode;
  }

  createGain(): GainNode {
    const node = new FakeGainNode();
    this.gains.push(node);
    return node as unknown as GainNode;
  }

  createDynamicsCompressor(): DynamicsCompressorNode {
    const node = new FakeDynamicsCompressorNode();
    this.compressors.push(node);
    return node as unknown as DynamicsCompressorNode;
  }
}

function makeFakeAudioBuffer(options: {
  duration?: number;
  length?: number;
  numberOfChannels?: number;
  samples?: number[] | Float32Array;
  amplitude?: number;
  waveform?: "constant" | "sine";
}): AudioBuffer {
  const length = options.length ?? 256;
  const numberOfChannels = options.numberOfChannels ?? 2;
  const duration = options.duration ?? 2.0;
  const channelArrays: Float32Array[] = [];

  for (let ch = 0; ch < numberOfChannels; ch += 1) {
    if (options.samples) {
      channelArrays.push(Float32Array.from(options.samples));
      continue;
    }
    const amplitude = options.amplitude ?? 0.05;
    const data = new Float32Array(length);
    for (let i = 0; i < length; i += 1) {
      data[i] =
        options.waveform === "sine"
          ? amplitude * Math.sin((2 * Math.PI * i) / 32)
          : amplitude;
    }
    channelArrays.push(data);
  }

  return {
    duration,
    length,
    numberOfChannels,
    sampleRate: 48_000,
    getChannelData: (channel: number) =>
      channelArrays[channel] ?? new Float32Array(length),
  } as unknown as AudioBuffer;
}

function encodeTag(tag: string): ArrayBuffer {
  const bytes = new TextEncoder().encode(tag);
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

function decodeTag(buffer: ArrayBuffer): string {
  return new TextDecoder().decode(new Uint8Array(buffer));
}

describe("computeDownwardLufsScale", () => {
  it("attenuates loud 0 dBFS square and sine clips toward -14 LUFS and never amplifies quiet clips", () => {
    const loudSquare = makeFakeAudioBuffer({
      amplitude: 1.0,
      waveform: "constant",
      length: 512,
    });
    const loudSine = makeFakeAudioBuffer({
      amplitude: 1.0,
      waveform: "sine",
      length: 512,
    });
    // -24 LUFS corresponds to rms ~= 10^((-24 + 0.691) / 20) ~= 0.0683
    const quietClip = makeFakeAudioBuffer({
      amplitude: 0.068,
      waveform: "constant",
      length: 512,
    });
    const silentClip = makeFakeAudioBuffer({
      amplitude: 0,
      waveform: "constant",
      length: 512,
    });

    const squareScale = computeDownwardLufsScale(loudSquare);
    const sineScale = computeDownwardLufsScale(loudSine);
    const quietScale = computeDownwardLufsScale(quietClip);
    const silentScale = computeDownwardLufsScale(silentClip);

    expect(squareScale).toBeCloseTo(Math.pow(10, (-14 - -0.691) / 20), 4);
    expect(squareScale).toBeLessThan(1.0);
    expect(sineScale).toBeCloseTo(
      Math.pow(10, (-14 - (20 * Math.log10(Math.SQRT1_2) - 0.691)) / 20),
      3,
    );
    expect(sineScale).toBeLessThan(1.0);
    expect(quietScale).toBe(1.0);
    expect(silentScale).toBe(1.0);
  });

  it("ignores non-finite samples so a single NaN cannot bypass downward attenuation", () => {
    const samples = Array.from({ length: 128 }, () => 1.0);
    samples[0] = Number.NaN;
    samples[1] = Number.POSITIVE_INFINITY;
    const bufferWithNan = makeFakeAudioBuffer({
      samples,
      length: samples.length,
      numberOfChannels: 1,
    });

    const scale = computeDownwardLufsScale(bufferWithNan);
    expect(scale).toBeCloseTo(Math.pow(10, (-14 - -0.691) / 20), 4);
    expect(scale).toBeLessThan(1.0);
  });
});

function makeSource(
  name: string,
  accountId = "acct-1",
  sha256?: string | null,
): SoundboardAudioSource {
  return {
    accountId,
    mxc: `mxc://example.org/${name}`,
    ...(sha256 !== undefined ? { sha256 } : {}),
  };
}

function sourceTag(source: SoundboardAudioSource): string {
  return `${source.accountId}::${source.mxc}::${source.sha256 ?? ""}`;
}

describe("SoundboardAudioEngine", () => {
  let nowMs: number;
  let buffersBySource: Map<string, AudioBuffer>;
  let fakeContext: FakeAudioContext;
  let fetchAudio: ReturnType<
    typeof vi.fn<(source: SoundboardAudioSource) => Promise<ArrayBuffer>>
  >;
  let applyOutputDevice: ReturnType<
    typeof vi.fn<(context: AudioContext, deviceId?: string) => Promise<boolean>>
  >;
  let deviceChangeListeners: Set<(deviceId: string) => void>;
  let subscribeOutputDeviceChanges: ReturnType<
    typeof vi.fn<(listener: (deviceId: string) => void) => () => void>
  >;

  function createEngine(
    overrides: ConstructorParameters<typeof SoundboardAudioEngine>[0] = {},
  ): SoundboardAudioEngine {
    return new SoundboardAudioEngine({
      now: () => nowMs,
      fetchAudio,
      createAudioContext: () => fakeContext as unknown as AudioContext,
      applyOutputDevice,
      subscribeOutputDeviceChanges,
      ...overrides,
    });
  }

  beforeEach(() => {
    nowMs = 10_000;
    buffersBySource = new Map<string, AudioBuffer>();
    fakeContext = new FakeAudioContext(async (arrayBuffer) => {
      const tag = decodeTag(arrayBuffer);
      return buffersBySource.get(tag) ?? makeFakeAudioBuffer({ duration: 2.0 });
    });
    fetchAudio = vi.fn(async (source: SoundboardAudioSource) =>
      encodeTag(sourceTag(source)),
    );
    applyOutputDevice = vi.fn(async () => true);
    deviceChangeListeners = new Set();
    subscribeOutputDeviceChanges = vi.fn((listener: (deviceId: string) => void) => {
      deviceChangeListeners.add(listener);
      return () => {
        deviceChangeListeners.delete(listener);
      };
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("builds the DynamicsCompressorNode audio graph and applies downward-only LUFS and master volume controls", async () => {
    const loudBuffer = makeFakeAudioBuffer({
      amplitude: 1.0,
      waveform: "constant",
      duration: 2.0,
    });
    const quietBuffer = makeFakeAudioBuffer({
      amplitude: 0.05,
      waveform: "constant",
      duration: 1.5,
    });
    buffersBySource.set(sourceTag(makeSource("loud")), loudBuffer);
    buffersBySource.set(sourceTag(makeSource("quiet")), quietBuffer);

    const engine = createEngine();
    engine.setMasterVolume(0.75);

    const loudRes = await engine.playRemoteTrigger({
      playId: "p-loud",
      senderUserId: "@alice:example.org",
      source: makeSource("loud"),
      cacheKey: "k-loud",
      volume: 0.8,
      receivedAtMs: nowMs,
      shouldSuppress: () => false,
    });
    expect(loudRes).toEqual({ status: "playing" });

    expect(fakeContext.compressors).toHaveLength(1);
    const compressor = fakeContext.compressors[0]!;
    expect(compressor.threshold.value).toBe(-6);
    expect(compressor.knee.value).toBe(6);
    expect(compressor.ratio.value).toBe(12);
    expect(compressor.attack.value).toBe(0.003);
    expect(compressor.release.value).toBe(0.15);
    expect(compressor.connectedTo).toContain(fakeContext.destination);

    const masterGain = fakeContext.gains[0]!;
    expect(masterGain.gain.value).toBe(0.75);
    expect(masterGain.connectedTo).toContain(compressor);

    const loudPerClipGain = fakeContext.gains[1]!;
    const loudSource = fakeContext.sources[0]!;
    expect(loudSource.connectedTo).toContain(loudPerClipGain);
    expect(loudPerClipGain.connectedTo).toContain(masterGain);
    expect(loudPerClipGain.gain.value).toBeCloseTo(
      0.8 * computeDownwardLufsScale(loudBuffer),
      5,
    );

    const quietRes = await engine.playRemoteTrigger({
      playId: "p-quiet",
      senderUserId: "@bob:example.org",
      source: makeSource("quiet"),
      cacheKey: "k-quiet",
      volume: 1.5, // clamped to 1.0
      receivedAtMs: nowMs,
      shouldSuppress: () => false,
    });
    expect(quietRes).toEqual({ status: "playing" });

    const quietPerClipGain = fakeContext.gains[2]!;
    expect(quietPerClipGain.gain.value).toBe(1.0);

    engine.setMuted(true);
    expect(masterGain.gain.value).toBe(0);
    engine.setMuted(false);
    expect(masterGain.gain.value).toBe(0.75);
    engine.setMasterVolume(2.5);
    expect(masterGain.gain.value).toBe(1);

    engine.dispose();
  });

  it("evicts LRU entries from the Tier-2 decoded AudioBuffer cache and promotes hits to MRU", async () => {
    // Each buffer = 50 frames * 2 channels * 4 bytes = 400 bytes.
    const make400B = () => makeFakeAudioBuffer({ length: 50, numberOfChannels: 2 });
    buffersBySource.set(sourceTag(makeSource("a")), make400B());
    buffersBySource.set(sourceTag(makeSource("b")), make400B());
    buffersBySource.set(sourceTag(makeSource("c")), make400B());
    // Oversized buffer = 300 frames * 2 channels * 4 bytes = 2400 bytes (> 1000 cap).
    buffersBySource.set(
      sourceTag(makeSource("huge")),
      makeFakeAudioBuffer({ length: 300, numberOfChannels: 2 }),
    );

    const engine = createEngine({ maxDecodedCacheBytes: 1000 });

    await engine.predecode("a", makeSource("a"));
    await engine.predecode("b", makeSource("b"));
    expect(engine.getDecodedCacheStats()).toEqual({ entries: 2, bytes: 800 });

    // Touch "a" via trigger so "b" becomes LRU.
    await engine.playRemoteTrigger({
      playId: "touch-a",
      senderUserId: "@alice:example.org",
      source: makeSource("a"),
      cacheKey: "a",
      receivedAtMs: nowMs,
    });
    expect(fetchAudio).toHaveBeenCalledTimes(2);

    // Inserting "c" (400 B) should evict "b", retaining "a" and "c".
    await engine.predecode("c", makeSource("c"));
    expect(engine.hasCachedDecoded("a")).toBe(true);
    expect(engine.hasCachedDecoded("b")).toBe(false);
    expect(engine.hasCachedDecoded("c")).toBe(true);
    expect(engine.getDecodedCacheStats()).toEqual({ entries: 2, bytes: 800 });

    // Single buffer larger than maxDecodedCacheBytes is skipped without evicting existing cache.
    await engine.predecode("huge", makeSource("huge"));
    expect(engine.hasCachedDecoded("huge")).toBe(false);
    expect(engine.hasCachedDecoded("a")).toBe(true);
    expect(engine.hasCachedDecoded("c")).toBe(true);
    expect(engine.getDecodedCacheStats()).toEqual({ entries: 2, bytes: 800 });

    engine.dispose();
  });

  it("cuts off only the same participant's prior clip with 40 ms linear fade-out and allows unlimited distinct participants simultaneously", async () => {
    const engine = createEngine();

    // Alice plays 1st clip, then 2nd clip -> 2nd clip immediately cuts off 1st with 40 ms fade-out.
    await engine.playRemoteTrigger({
      playId: "a-1",
      senderUserId: "@alice:example.org",
      source: makeSource("horn"),
      cacheKey: "horn",
      volume: 0.9,
      receivedAtMs: nowMs,
    });
    expect(engine.getActiveVoiceCount()).toBe(1);

    await engine.playRemoteTrigger({
      playId: "a-2",
      senderUserId: "@alice:example.org",
      source: makeSource("horn"),
      cacheKey: "horn",
      volume: 0.9,
      receivedAtMs: nowMs,
    });
    expect(engine.getActiveVoiceCount()).toBe(1);
    const aliceFirstSource = fakeContext.sources[0]!;
    const aliceFirstGain = fakeContext.gains[1]!;
    expect(aliceFirstGain.gain.cancelScheduledValues).toHaveBeenCalledWith(10.0);
    expect(aliceFirstGain.gain.setValueAtTime).toHaveBeenCalledWith(
      expect.any(Number),
      10.0,
    );
    expect(aliceFirstGain.gain.linearRampToValueAtTime).toHaveBeenCalledWith(
      SOUNDBOARD_FADE_TARGET_GAIN,
      10.0 + SOUNDBOARD_FADE_OUT_SECONDS,
    );
    expect(aliceFirstSource.stop).toHaveBeenLastCalledWith(
      10.0 + SOUNDBOARD_FADE_OUT_SECONDS,
    );
    const aliceSecondSource = fakeContext.sources[1]!;
    expect(aliceSecondSource.stop).toHaveBeenCalledTimes(1);

    // 7 other participants each trigger a clip (8 distinct participants total, exceeding old global cap of 6).
    // None of them may cut off Alice or each other.
    fakeContext.currentTime = 11.5;
    for (let i = 1; i <= 7; i += 1) {
      await engine.playRemoteTrigger({
        playId: `other-${i}`,
        senderUserId: `@user${i}:example.org`,
        source: makeSource("horn"),
        cacheKey: "horn",
        receivedAtMs: nowMs,
      });
    }
    expect(engine.getActiveVoiceCount()).toBe(8);
    // Alice's active clip and all 7 other users' clips still only have their initial hard stop.
    for (let idx = 1; idx <= 8; idx += 1) {
      expect(fakeContext.sources[idx]!.stop).toHaveBeenCalledTimes(1);
    }

    // Alice triggers a 3rd clip -> cuts off ONLY Alice's 2nd clip; other 7 users stay playing.
    fakeContext.currentTime = 12.0;
    await engine.playRemoteTrigger({
      playId: "a-3",
      senderUserId: "@alice:example.org",
      source: makeSource("horn"),
      cacheKey: "horn",
      receivedAtMs: nowMs,
    });
    expect(engine.getActiveVoiceCount()).toBe(8);
    expect(aliceSecondSource.stop).toHaveBeenLastCalledWith(
      12.0 + SOUNDBOARD_FADE_OUT_SECONDS,
    );
    for (let idx = 2; idx <= 8; idx += 1) {
      expect(fakeContext.sources[idx]!.stop).toHaveBeenCalledTimes(1);
    }

    engine.dispose();
  });

  it("cancels an earlier slow cold-cache decode when the same participant triggers a newer clip", async () => {
    const slowFetch = deferred<ArrayBuffer>();
    const fastFetch = deferred<ArrayBuffer>();
    const failFetch = deferred<ArrayBuffer>();
    fetchAudio.mockImplementation(async (source) => {
      if (source.mxc.endsWith("/slow")) return slowFetch.promise;
      if (source.mxc.endsWith("/fail")) return failFetch.promise;
      if (source.mxc.endsWith("/fast")) return fastFetch.promise;
      return encodeTag(sourceTag(source));
    });

    const raceEngine = createEngine();
    await raceEngine.playRemoteTrigger({
      playId: "bob-1",
      senderUserId: "@bob:example.org",
      source: makeSource("bob"),
      cacheKey: "bob-key",
      receivedAtMs: nowMs,
    });
    const bobSource = fakeContext.sources[fakeContext.sources.length - 1]!;

    // Alice triggers slow clip, then immediately triggers fast clip.
    const aliceSlow = raceEngine.playRemoteTrigger({
      playId: "alice-slow",
      senderUserId: "@alice:example.org",
      source: makeSource("slow"),
      cacheKey: "slow-key",
      receivedAtMs: nowMs,
    });
    const aliceFast = raceEngine.playRemoteTrigger({
      playId: "alice-fast",
      senderUserId: "@alice:example.org",
      source: makeSource("fast"),
      cacheKey: "fast-key",
      receivedAtMs: nowMs,
    });

    fastFetch.resolve(encodeTag(sourceTag(makeSource("fast"))));
    expect(await aliceFast).toEqual({ status: "playing" });
    const aliceFastSource = fakeContext.sources[fakeContext.sources.length - 1]!;
    expect(raceEngine.getActiveVoiceCount()).toBe(2);

    // Slow clip finishes AFTER fast clip -> must return stopped and NOT cut off alice-fast or bob-1.
    slowFetch.resolve(encodeTag(sourceTag(makeSource("slow"))));
    expect(await aliceSlow).toEqual({ status: "stopped" });
    expect(raceEngine.getActiveVoiceCount()).toBe(2);
    expect(aliceFastSource.stop).toHaveBeenCalledTimes(1);
    expect(bobSource.stop).toHaveBeenCalledTimes(1);

    // An already-stale trigger for Alice must NOT cut off alice-fast.
    const staleRes = await raceEngine.playRemoteTrigger({
      playId: "alice-stale",
      senderUserId: "@alice:example.org",
      source: makeSource("bob"),
      cacheKey: "bob-key",
      receivedAtMs: nowMs - 5_000,
    });
    expect(staleRes).toEqual({ status: "stale" });
    expect(raceEngine.getActiveVoiceCount()).toBe(2);
    expect(aliceFastSource.stop).toHaveBeenCalledTimes(1);

    // A slow failing clip superseded by a newer clip returns stopped instead of throwing.
    const aliceFail = raceEngine.playRemoteTrigger({
      playId: "alice-fail",
      senderUserId: "@alice:example.org",
      source: makeSource("fail"),
      cacheKey: "fail-key",
      receivedAtMs: nowMs,
    });
    // Starting alice-fail already cut off alice-fast immediately.
    expect(raceEngine.getActiveVoiceCount()).toBe(1);
    const aliceAfterFail = await raceEngine.playRemoteTrigger({
      playId: "alice-recover",
      senderUserId: "@alice:example.org",
      source: makeSource("bob"),
      cacheKey: "bob-key",
      receivedAtMs: nowMs,
    });
    expect(aliceAfterFail).toEqual({ status: "playing" });
    failFetch.reject(new Error("network failed"));
    expect(await aliceFail).toEqual({ status: "stopped" });
    expect(raceEngine.getActiveVoiceCount()).toBe(2);
    expect(bobSource.stop).toHaveBeenCalledTimes(1);

    raceEngine.dispose();
  });

  it("enforces the 15.0 s hard playback duration cutoff on longer clips within decode bounds", async () => {
    buffersBySource.set(sourceTag(makeSource("long")), makeFakeAudioBuffer({ duration: 15.8 }));
    buffersBySource.set(sourceTag(makeSource("short")), makeFakeAudioBuffer({ duration: 2.4 }));

    const engine = createEngine();
    fakeContext.currentTime = 5.0;

    await engine.playRemoteTrigger({
      playId: "long-1",
      senderUserId: "@alice:example.org",
      source: makeSource("long"),
      cacheKey: "long",
      receivedAtMs: nowMs,
    });
    expect(fakeContext.sources[0]!.start).toHaveBeenCalledWith(5.0);
    expect(fakeContext.sources[0]!.stop).toHaveBeenCalledWith(
      5.0 + SOUNDBOARD_MAX_PLAYBACK_DURATION_SECONDS,
    );

    await engine.playRemoteTrigger({
      playId: "short-1",
      senderUserId: "@alice:example.org",
      source: makeSource("short"),
      cacheKey: "short",
      receivedAtMs: nowMs,
    });
    expect(fakeContext.sources[1]!.start).toHaveBeenCalledWith(5.0);
    expect(fakeContext.sources[1]!.stop).toHaveBeenCalledWith(7.4);

    engine.dispose();
  });

  it("caches slow cold-cache clips, skips remote playback past 3_000 ms, and honors maxStaleMs: null for local self-echo", async () => {
    const slowFetch = deferred<ArrayBuffer>();
    fetchAudio.mockImplementationOnce(() => slowFetch.promise);

    const engine = createEngine();
    const receivedAtMs = nowMs;

    const stalePlayPromise = engine.playRemoteTrigger({
      playId: "slow-1",
      senderUserId: "@alice:example.org",
      source: makeSource("cold"),
      cacheKey: "cold-key",
      receivedAtMs,
    });

    // Advance clock past 3_000 ms threshold before fetch resolves.
    nowMs = receivedAtMs + 3_001;
    slowFetch.resolve(encodeTag(sourceTag(makeSource("cold"))));

    const staleResult = await stalePlayPromise;
    expect(staleResult).toEqual({ status: "stale" });
    expect(fakeContext.sources).toHaveLength(0);
    expect(engine.hasCachedDecoded("cold-key")).toBe(true);

    // Fresh trigger (at exact <= 3_000 ms boundary) plays immediately from Tier-2 cache with zero extra fetch.
    const freshResult = await engine.playRemoteTrigger({
      playId: "fresh-1",
      senderUserId: "@alice:example.org",
      source: makeSource("cold"),
      cacheKey: "cold-key",
      receivedAtMs: nowMs - 3_000,
    });
    expect(freshResult).toEqual({ status: "playing" });
    expect(fetchAudio).toHaveBeenCalledTimes(1);
    expect(fakeContext.sources).toHaveLength(1);

    // Local self-echo with maxStaleMs: null still plays even when cold fetch exceeds 3_000 ms.
    const slowLocalFetch = deferred<ArrayBuffer>();
    fetchAudio.mockImplementationOnce(() => slowLocalFetch.promise);
    const localStart = nowMs;
    const localPlay = engine.playRemoteTrigger({
      playId: "local-slow",
      senderUserId: "@me:example.org",
      source: makeSource("cold-local"),
      cacheKey: "cold-local-key",
      receivedAtMs: localStart,
      maxStaleMs: null,
    });
    nowMs = localStart + 5_000;
    slowLocalFetch.resolve(encodeTag(sourceTag(makeSource("cold-local"))));
    expect(await localPlay).toEqual({ status: "playing" });
    expect(fakeContext.sources).toHaveLength(2);

    engine.dispose();
  });

  it("starts fetchAudio without waiting for applyOutputDevice or context.resume and decodes predecode on suspended contexts", async () => {
    fakeContext.state = "suspended";
    const pendingSink = deferred<boolean>();
    applyOutputDevice.mockImplementationOnce(() => pendingSink.promise);
    const pendingResume = deferred<void>();
    fakeContext.resume.mockImplementationOnce(() => pendingResume.promise);

    const engine = createEngine();

    // predecode must complete while applyOutputDevice is still pending and without calling resume().
    const decoded = await engine.predecode("warm-key", makeSource("warm"));
    expect(decoded).toBe(true);
    expect(fetchAudio).toHaveBeenCalledTimes(1);
    expect(fakeContext.resume).not.toHaveBeenCalled();

    // Playing later awaits sink init + resume before starting the source node.
    const playPromise = engine.playRemoteTrigger({
      playId: "after-warm",
      senderUserId: "@alice:example.org",
      source: makeSource("warm"),
      cacheKey: "warm-key",
      receivedAtMs: nowMs,
    });
    expect(fakeContext.sources).toHaveLength(0);

    pendingSink.resolve(true);
    await vi.waitFor(() => {
      expect(fakeContext.resume).toHaveBeenCalledTimes(1);
    });
    fakeContext.state = "running";
    pendingResume.resolve();

    expect(await playPromise).toEqual({ status: "playing" });
    expect(fakeContext.sources).toHaveLength(1);

    engine.dispose();
  });

  it("re-checks staleness and suppression after awaiting sinkInitPromise and context.resume()", async () => {
    // 1. Stale check after slow context.resume() on a warm-cache remote trigger.
    fakeContext.state = "suspended";
    const slowResume = deferred<void>();
    fakeContext.resume.mockImplementationOnce(() => slowResume.promise);

    const engine = createEngine();
    await engine.predecode("warm-stale", makeSource("warm-stale"));

    const staleTriggerStart = nowMs;
    const staleAfterResume = engine.playRemoteTrigger({
      playId: "stale-after-resume",
      senderUserId: "@alice:example.org",
      source: makeSource("warm-stale"),
      cacheKey: "warm-stale",
      receivedAtMs: staleTriggerStart,
    });

    await vi.waitFor(() => {
      expect(fakeContext.resume).toHaveBeenCalledTimes(1);
    });
    nowMs = staleTriggerStart + 5_000;
    fakeContext.state = "running";
    slowResume.resolve();

    expect(await staleAfterResume).toEqual({ status: "stale" });
    expect(fakeContext.sources).toHaveLength(0);
    engine.dispose();

    // 2. Suppression check after slow applyOutputDevice() on a warm-cache remote trigger.
    const pendingSink = deferred<boolean>();
    applyOutputDevice.mockImplementationOnce(() => pendingSink.promise);
    fakeContext.state = "running";
    const engine2 = createEngine();
    await engine2.predecode("warm-sup", makeSource("warm-sup"));

    let suppressed = false;
    const suppressedAfterSink = engine2.playRemoteTrigger({
      playId: "suppressed-after-sink",
      senderUserId: "@alice:example.org",
      source: makeSource("warm-sup"),
      cacheKey: "warm-sup",
      receivedAtMs: nowMs,
      shouldSuppress: () => suppressed,
    });

    suppressed = true;
    pendingSink.resolve(true);

    expect(await suppressedAfterSink).toEqual({ status: "suppressed" });
    expect(fakeContext.sources).toHaveLength(0);
    engine2.dispose();
  });

  it("performs zero fetches when suppressed by deafened, muted, volume 0, or per-sender mute", async () => {
    const engine = createEngine();

    expect(
      await engine.playRemoteTrigger({
        playId: "sup-1",
        senderUserId: "@alice:example.org",
        source: makeSource("one"),
        cacheKey: "k1",
        receivedAtMs: nowMs,
        shouldSuppress: () => true,
      }),
    ).toEqual({ status: "suppressed" });

    engine.setMuted(true);
    expect(
      await engine.playRemoteTrigger({
        playId: "sup-2",
        senderUserId: "@alice:example.org",
        source: makeSource("two"),
        cacheKey: "k2",
        receivedAtMs: nowMs,
        shouldSuppress: () => false,
      }),
    ).toEqual({ status: "suppressed" });
    expect(await engine.predecode("k2", makeSource("two"))).toBe(false);

    engine.setMuted(false);
    engine.setMasterVolume(0);
    expect(
      await engine.playRemoteTrigger({
        playId: "sup-3",
        senderUserId: "@alice:example.org",
        source: makeSource("three"),
        cacheKey: "k3",
        receivedAtMs: nowMs,
        shouldSuppress: () => false,
      }),
    ).toEqual({ status: "suppressed" });

    expect(fetchAudio).not.toHaveBeenCalled();

    // Post-download suppression: user deafens while download is in flight.
    engine.setMasterVolume(1);
    let deafened = false;
    const pendingFetch = deferred<ArrayBuffer>();
    fetchAudio.mockImplementationOnce(() => pendingFetch.promise);
    const inFlightPlay = engine.playRemoteTrigger({
      playId: "sup-mid",
      senderUserId: "@alice:example.org",
      source: makeSource("four"),
      cacheKey: "k4",
      receivedAtMs: nowMs,
      shouldSuppress: () => deafened,
    });
    deafened = true;
    pendingFetch.resolve(encodeTag(sourceTag(makeSource("four"))));

    expect(await inFlightPlay).toEqual({ status: "suppressed" });
    expect(fakeContext.sources).toHaveLength(0);
    expect(engine.hasCachedDecoded("k4")).toBe(true);

    engine.dispose();
  });

  it("deduplicates concurrent in-flight fetches and honors stopPlay, stopSender, and stopAll", async () => {
    const sharedFetch = deferred<ArrayBuffer>();
    fetchAudio.mockImplementationOnce(() => sharedFetch.promise);

    const engine = createEngine();
    const p1 = engine.playRemoteTrigger({
      playId: "p-in-flight-cancelled",
      senderUserId: "@alice:example.org",
      source: makeSource("shared"),
      cacheKey: "shared-key",
      receivedAtMs: nowMs,
    });
    const p2 = engine.playRemoteTrigger({
      playId: "p-in-flight-kept",
      senderUserId: "@bob:example.org",
      source: makeSource("shared"),
      cacheKey: "shared-key",
      receivedAtMs: nowMs,
    });

    // Stop p1 while download is still in flight.
    engine.stopPlay("p-in-flight-cancelled");
    sharedFetch.resolve(encodeTag(sourceTag(makeSource("shared"))));

    expect(await p1).toEqual({ status: "stopped" });
    expect(await p2).toEqual({ status: "playing" });
    expect(fetchAudio).toHaveBeenCalledTimes(1);
    expect(engine.getActiveVoiceCount()).toBe(1);

    // Start a clip from Alice and a replacement clip from Bob (cutting off Bob's first clip), then stopSender(Bob).
    await engine.playRemoteTrigger({
      playId: "alice-active",
      senderUserId: "@alice:example.org",
      source: makeSource("shared"),
      cacheKey: "shared-key",
      receivedAtMs: nowMs,
    });
    fakeContext.currentTime = 15.0;
    await engine.playRemoteTrigger({
      playId: "bob-active-2",
      senderUserId: "@bob:example.org",
      source: makeSource("shared"),
      cacheKey: "shared-key",
      receivedAtMs: nowMs,
    });
    expect(engine.getActiveVoiceCount()).toBe(2);
    expect(fakeContext.sources[0]!.stop).toHaveBeenLastCalledWith(
      15.0 + SOUNDBOARD_FADE_OUT_SECONDS,
    );

    fakeContext.currentTime = 20.0;
    engine.stopSender("@bob:example.org");
    expect(engine.getActiveVoiceCount()).toBe(1);
    expect(fakeContext.sources[2]!.stop).toHaveBeenLastCalledWith(
      20.0 + SOUNDBOARD_FADE_OUT_SECONDS,
    );
    // Alice's clip was not stopped by stopSender(Bob).
    expect(fakeContext.sources[1]!.stop).toHaveBeenCalledTimes(1);

    // stopAll fades out Alice's clip and cancels any in-flight play.
    const lateFetch = deferred<ArrayBuffer>();
    fetchAudio.mockImplementationOnce(() => lateFetch.promise);
    const latePlay = engine.playRemoteTrigger({
      playId: "late-1",
      senderUserId: "@carol:example.org",
      source: makeSource("late"),
      cacheKey: "late-key",
      receivedAtMs: nowMs,
    });

    fakeContext.currentTime = 22.0;
    engine.stopAll();
    expect(engine.getActiveVoiceCount()).toBe(0);
    expect(fakeContext.sources[1]!.stop).toHaveBeenLastCalledWith(
      22.0 + SOUNDBOARD_FADE_OUT_SECONDS,
    );

    lateFetch.resolve(encodeTag(sourceTag(makeSource("late"))));
    expect(await latePlay).toEqual({ status: "stopped" });

    engine.dispose();
  });

  it("cancels prior local preview with 40 ms fade and supports explicit previewVolume", async () => {
    buffersBySource.set(
      sourceTag(makeSource("preview-long")),
      makeFakeAudioBuffer({ duration: 15.8 }),
    );
    buffersBySource.set(
      sourceTag(makeSource("preview-2")),
      makeFakeAudioBuffer({ duration: 1.5 }),
    );

    const engine = createEngine();
    engine.setMuted(true);

    fakeContext.currentTime = 3.0;
    const first = await engine.previewSound({
      cacheKey: "prev-1",
      source: makeSource("preview-long"),
      volume: 0.8,
      previewVolume: 0.5,
    });
    expect(first).toEqual({ status: "playing" });

    const compressor = fakeContext.compressors[0]!;
    const firstPreviewSource = fakeContext.sources[0]!;
    const firstPreviewGain = fakeContext.gains[1]!;
    // Explicit previewVolume routes directly to DynamicsCompressorNode even when master is muted.
    expect(firstPreviewGain.connectedTo).toContain(compressor);
    expect(firstPreviewGain.gain.value).toBeCloseTo(0.4, 5);
    expect(firstPreviewSource.stop).toHaveBeenCalledWith(
      3.0 + SOUNDBOARD_MAX_PLAYBACK_DURATION_SECONDS,
    );

    fakeContext.currentTime = 4.0;
    const second = await engine.previewSound({
      cacheKey: "prev-2",
      source: makeSource("preview-2"),
      volume: 1.0,
    });
    expect(second).toEqual({ status: "playing" });
    expect(firstPreviewGain.gain.linearRampToValueAtTime).toHaveBeenCalledWith(
      SOUNDBOARD_FADE_TARGET_GAIN,
      4.0 + SOUNDBOARD_FADE_OUT_SECONDS,
    );
    expect(firstPreviewSource.stop).toHaveBeenLastCalledWith(
      4.0 + SOUNDBOARD_FADE_OUT_SECONDS,
    );

    engine.dispose();
  });

  it("applies resolved output sink on init, preference change, and devicechange, and cleans up on dispose", async () => {
    const engine = createEngine();

    await engine.playRemoteTrigger({
      playId: "sink-1",
      senderUserId: "@alice:example.org",
      source: makeSource("sink"),
      cacheKey: "sink-key",
      receivedAtMs: nowMs,
    });

    expect(applyOutputDevice).toHaveBeenCalledTimes(1);
    expect(applyOutputDevice).toHaveBeenCalledWith(fakeContext);
    expect(subscribeOutputDeviceChanges).toHaveBeenCalledTimes(1);

    // Preference change / devicechange notification re-applies sink ID.
    for (const listener of deviceChangeListeners) {
      listener("linux-webrtc-output-new");
    }
    expect(applyOutputDevice).toHaveBeenCalledTimes(2);
    expect(applyOutputDevice).toHaveBeenLastCalledWith(
      fakeContext,
      "linux-webrtc-output-new",
    );

    engine.dispose();
    expect(deviceChangeListeners.size).toBe(0);
    expect(fakeContext.close).toHaveBeenCalledTimes(1);
  });

  it("cancels an in-flight previewSound when stopPreview is called before decode resolves", async () => {
    const slowPreviewFetch = deferred<ArrayBuffer>();
    fetchAudio.mockImplementationOnce(() => slowPreviewFetch.promise);

    const engine = createEngine();
    const previewPromise = engine.previewSound({
      cacheKey: "acct-a::mxc://example.org/prev",
      source: makeSource("slow-preview", "acct-a"),
      volume: 1.0,
    });

    // stopPreview while activePreview is still null must invalidate the in-flight preview.
    engine.stopPreview();
    slowPreviewFetch.resolve(encodeTag(sourceTag(makeSource("slow-preview", "acct-a"))));

    expect(await previewPromise).toEqual({ status: "cancelled" });
    expect(fakeContext.sources).toHaveLength(0);

    engine.dispose();
  });

  it("isolates Tier-2 decoded cache by account prefix and clears retired entries and in-flight decodes", async () => {
    const engine = createEngine();
    const keyA = soundboardDecodedCacheKey("acct-a", "mxc://example.org/shared");
    const keyB = soundboardDecodedCacheKey("acct-b", "mxc://example.org/shared");

    await engine.predecode(keyA, makeSource("shared", "acct-a"));
    expect(engine.hasCachedDecoded(keyA)).toBe(true);
    expect(engine.hasCachedDecoded(keyB)).toBe(false);

    // Account B cannot hit Account A's cached AudioBuffer.
    await engine.playRemoteTrigger({
      playId: "b-1",
      senderUserId: "@bob:example.org",
      source: makeSource("shared", "acct-b"),
      cacheKey: keyB,
      receivedAtMs: nowMs,
    });
    expect(fetchAudio).toHaveBeenCalledTimes(2);
    expect(engine.hasCachedDecoded(keyB)).toBe(true);

    // Start an in-flight decode for Account A, then retire Account A before it finishes.
    const inFlightA = deferred<ArrayBuffer>();
    fetchAudio.mockImplementationOnce(() => inFlightA.promise);
    const keyAInFlight = soundboardDecodedCacheKey("acct-a", "mxc://example.org/late");
    const predecodePromise = engine.predecode(keyAInFlight, makeSource("late", "acct-a"));

    engine.clearCacheByPrefix("acct-a::");
    expect(engine.hasCachedDecoded(keyA)).toBe(false);
    expect(engine.hasCachedDecoded(keyB)).toBe(true);

    inFlightA.resolve(encodeTag(sourceTag(makeSource("late", "acct-a"))));
    expect(await predecodePromise).toBe(false);
    expect(engine.hasCachedDecoded(keyAInFlight)).toBe(false);

    // clearCache wipes all remaining accounts.
    engine.clearCache();
    expect(engine.getDecodedCacheStats()).toEqual({ entries: 0, bytes: 0 });

    engine.dispose();
  });

  it("refuses cross-sender playId clobbering for both active voices and in-flight decodes", async () => {
    const engine = createEngine();

    // 1. Active voice owned by Alice cannot be clobbered by Bob reusing the same playId.
    const aliceRes = await engine.playRemoteTrigger({
      playId: "shared-play-id",
      senderUserId: "@alice:example.org",
      source: makeSource("alice", "acct-a"),
      cacheKey: soundboardDecodedCacheKey("acct-a", "mxc://example.org/alice"),
      receivedAtMs: nowMs,
    });
    expect(aliceRes).toEqual({ status: "playing" });
    expect(fakeContext.sources).toHaveLength(1);
    const aliceSource = fakeContext.sources[0]!;

    const bobRes = await engine.playRemoteTrigger({
      playId: "shared-play-id",
      senderUserId: "@bob:example.org",
      source: makeSource("bob", "acct-a"),
      cacheKey: soundboardDecodedCacheKey("acct-a", "mxc://example.org/bob"),
      receivedAtMs: nowMs,
    });
    expect(bobRes).toEqual({ status: "suppressed" });
    expect(fakeContext.sources).toHaveLength(1);
    expect(aliceSource.stop).toHaveBeenCalledTimes(1); // Only initial hard-stop, not faded out.

    // 2. In-flight decode owned by Alice cannot be cancelled/replaced by Bob reusing playId.
    const slowAliceFetch = deferred<ArrayBuffer>();
    fetchAudio.mockImplementationOnce(() => slowAliceFetch.promise);

    const aliceInFlight = engine.playRemoteTrigger({
      playId: "inflight-play-id",
      senderUserId: "@alice:example.org",
      source: makeSource("alice-slow", "acct-a"),
      cacheKey: soundboardDecodedCacheKey("acct-a", "mxc://example.org/alice-slow"),
      receivedAtMs: nowMs,
    });

    const bobCollision = await engine.playRemoteTrigger({
      playId: "inflight-play-id",
      senderUserId: "@bob:example.org",
      source: makeSource("bob-fast", "acct-a"),
      cacheKey: soundboardDecodedCacheKey("acct-a", "mxc://example.org/bob-fast"),
      receivedAtMs: nowMs,
    });
    expect(bobCollision).toEqual({ status: "suppressed" });

    slowAliceFetch.resolve(encodeTag(sourceTag(makeSource("alice-slow", "acct-a"))));
    expect(await aliceInFlight).toEqual({ status: "playing" });
    // Alice's second clip replaced her first clip so she still has only 1 active voice.
    expect(engine.getActiveVoiceCount()).toBe(1);

    engine.dispose();
  });

  it("binds Tier-2 RAM cache key to both mxc and sha256 so external hash never aliases another mxc", async () => {
    const engine = createEngine();
    const sharedHash = "base64:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
    const externalKey = soundboardDecodedCacheKey(
      "acct-a",
      "mxc://evil.example/external",
      sharedHash,
    );
    const roomKey = soundboardDecodedCacheKey(
      "acct-a",
      "mxc://room.example/local",
      sharedHash,
    );

    expect(externalKey).not.toBe(roomKey);

    await engine.predecode(externalKey, {
      accountId: "acct-a",
      mxc: "mxc://evil.example/external",
      sha256: sharedHash,
    });
    expect(engine.hasCachedDecoded(externalKey)).toBe(true);
    expect(engine.hasCachedDecoded(roomKey)).toBe(false);

    await engine.playRemoteTrigger({
      playId: "room-play",
      senderUserId: "@alice:example.org",
      source: {
        accountId: "acct-a",
        mxc: "mxc://room.example/local",
        sha256: sharedHash,
      },
      cacheKey: roomKey,
      receivedAtMs: nowMs,
    });
    expect(fetchAudio).toHaveBeenCalledTimes(2);
    expect(engine.hasCachedDecoded(roomKey)).toBe(true);

    engine.dispose();
  });

  it("isolates Tier-2 RAM decoded cache keys by roomId when provided for strict-E2EE clips", async () => {
    const engine = createEngine();
    const mxc = "mxc://room.example/encrypted";
    const sha = "base64:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=";
    const roomAKey = soundboardDecodedCacheKey("acct-a", mxc, sha, "!room-a:example.org");
    const roomBKey = soundboardDecodedCacheKey("acct-a", mxc, sha, "!room-b:example.org");
    const globalKey = soundboardDecodedCacheKey("acct-a", mxc, sha);

    expect(roomAKey).not.toBe(roomBKey);
    expect(roomAKey).not.toBe(globalKey);
    expect(roomAKey.startsWith("acct-a::")).toBe(true);

    await engine.predecode(roomAKey, {
      accountId: "acct-a",
      mxc,
      sha256: sha,
      roomId: "!room-a:example.org",
    });
    expect(engine.hasCachedDecoded(roomAKey)).toBe(true);
    expect(engine.hasCachedDecoded(roomBKey)).toBe(false);
    expect(engine.hasCachedDecoded(globalKey)).toBe(false);

    engine.clearCacheByPrefix("acct-a::");
    expect(engine.hasCachedDecoded(roomAKey)).toBe(false);

    engine.dispose();
  });

  it("interleaves stereo and mono AudioBuffers to clamped little-endian i16 bytes and base64", () => {
    const stereoBuffer = {
      sampleRate: SOUNDBOARD_COMPAT_SAMPLE_RATE,
      numberOfChannels: 2,
      length: 3,
      duration: 3 / SOUNDBOARD_COMPAT_SAMPLE_RATE,
      getChannelData: (channel: number) =>
        channel === 0
          ? new Float32Array([0, 1.5, -1.5])
          : new Float32Array([-0.5, 0.5, -1]),
    } as unknown as AudioBuffer;

    const bytes = interleaveAudioBufferToStereoI16Bytes(stereoBuffer);
    expect(bytes.byteLength).toBe(3 * SOUNDBOARD_COMPAT_CHANNELS * 2);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    expect(view.getInt16(0, true)).toBe(0);
    expect(view.getInt16(2, true)).toBe(-16384);
    expect(view.getInt16(4, true)).toBe(32767);
    expect(view.getInt16(6, true)).toBe(16384);
    expect(view.getInt16(8, true)).toBe(-32768);
    expect(view.getInt16(10, true)).toBe(-32768);

    const b64 = encodeBytesToBase64(bytes);
    expect(b64.length).toBeGreaterThan(0);
    const decoded = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    expect(Array.from(decoded)).toEqual(Array.from(bytes));

    // Mono input duplicates channel 0 across L and R.
    const monoBuffer = {
      sampleRate: SOUNDBOARD_COMPAT_SAMPLE_RATE,
      numberOfChannels: 1,
      length: 2,
      duration: 2 / SOUNDBOARD_COMPAT_SAMPLE_RATE,
      getChannelData: () => new Float32Array([0.5, -0.25]),
    } as unknown as AudioBuffer;
    const monoBytes = interleaveAudioBufferToStereoI16Bytes(monoBuffer);
    const monoView = new DataView(
      monoBytes.buffer,
      monoBytes.byteOffset,
      monoBytes.byteLength,
    );
    expect(monoView.getInt16(0, true)).toBe(16384);
    expect(monoView.getInt16(2, true)).toBe(16384);
    expect(monoView.getInt16(4, true)).toBe(-8192);
    expect(monoView.getInt16(6, true)).toBe(-8192);
  });

  it("renderCompatPcm48kStereoI16 resamples with LUFS/compressor, caps at 15s, and returns null if OfflineAudioContext is unavailable", async () => {
    const renderedBuffer = {
      sampleRate: SOUNDBOARD_COMPAT_SAMPLE_RATE,
      numberOfChannels: 2,
      length: 4,
      duration: 4 / SOUNDBOARD_COMPAT_SAMPLE_RATE,
      getChannelData: (ch: number) =>
        ch === 0
          ? new Float32Array([0.25, -0.25, 0.5, -0.5])
          : new Float32Array([0.25, -0.25, 0.5, -0.5]),
    } as unknown as AudioBuffer;

    const createOfflineAudioContext = vi.fn(
      (_channels: number, _length: number, _sampleRate: number) => {
        const gainNode = new FakeGainNode();
        const compressorNode = new FakeDynamicsCompressorNode();
        const sourceNode = new FakeAudioBufferSourceNode();
        return {
          destination: {},
          createBufferSource: () => sourceNode,
          createGain: () => gainNode,
          createDynamicsCompressor: () => compressorNode,
          startRendering: vi.fn(async () => renderedBuffer),
        } as unknown as OfflineAudioContext;
      },
    );

    const engine = createEngine({ createOfflineAudioContext });
    const src = makeSource("compat-clip", "acct-a");
    const cacheKey = soundboardDecodedCacheKey("acct-a", src.mxc);

    const pcmBytes = await engine.renderCompatPcm48kStereoI16(src, cacheKey, 0.8);
    expect(pcmBytes).not.toBeNull();
    expect(pcmBytes?.byteLength).toBe(4 * SOUNDBOARD_COMPAT_CHANNELS * 2);
    expect(createOfflineAudioContext).toHaveBeenCalledTimes(1);
    const [channels, frames, sampleRate] = createOfflineAudioContext.mock.calls[0]!;
    expect(channels).toBe(SOUNDBOARD_COMPAT_CHANNELS);
    expect(sampleRate).toBe(SOUNDBOARD_COMPAT_SAMPLE_RATE);
    expect(frames).toBeGreaterThan(0);
    expect(frames).toBeLessThanOrEqual(SOUNDBOARD_COMPAT_MAX_FRAMES);

    // Graceful null when OfflineAudioContext factory throws/is unavailable.
    const fallbackEngine = createEngine({
      createOfflineAudioContext: () => null,
    });
    expect(
      await fallbackEngine.renderCompatPcm48kStereoI16(src, cacheKey, 1.0),
    ).toBeNull();

    engine.dispose();
    fallbackEngine.dispose();
  });

  it("negative-caches oversized or over-duration clips without repeat decodes and bounds concurrent in-flight decodes", async () => {
    buffersBySource.set(
      sourceTag(makeSource("huge-pcm")),
      makeFakeAudioBuffer({ length: 300, numberOfChannels: 2, duration: 1.0 }),
    );
    buffersBySource.set(
      sourceTag(makeSource("huge-duration")),
      makeFakeAudioBuffer({ length: 50, numberOfChannels: 2, duration: 120.0 }),
    );

    const engine = createEngine({
      maxDecodedCacheBytes: 1000,
      maxConcurrentDecodes: 2,
    });

    // 1. Oversized PCM buffer (> maxDecodedCacheBytes) is rejected and negative-cached.
    await expect(
      engine.playRemoteTrigger({
        playId: "huge-1",
        senderUserId: "@alice:example.org",
        source: makeSource("huge-pcm"),
        cacheKey: "acct-a::huge-pcm",
        receivedAtMs: nowMs,
      }),
    ).rejects.toThrow(/decoded safety limits/i);
    expect(fetchAudio).toHaveBeenCalledTimes(1);

    // Replay of the same key is rejected immediately from negative cache with zero fetch/decode.
    await expect(
      engine.playRemoteTrigger({
        playId: "huge-2",
        senderUserId: "@alice:example.org",
        source: makeSource("huge-pcm"),
        cacheKey: "acct-a::huge-pcm",
        receivedAtMs: nowMs,
      }),
    ).rejects.toThrow(/decoded safety limits/i);
    expect(fetchAudio).toHaveBeenCalledTimes(1);

    // 2. Over-duration clip (> 16.0 s) is rejected and negative-cached.
    await expect(
      engine.playRemoteTrigger({
        playId: "dur-1",
        senderUserId: "@alice:example.org",
        source: makeSource("huge-duration"),
        cacheKey: "acct-a::huge-duration",
        receivedAtMs: nowMs,
      }),
    ).rejects.toThrow(/decoded safety limits/i);
    expect(fetchAudio).toHaveBeenCalledTimes(2);
    expect(
      await engine.predecode("acct-a::huge-duration", makeSource("huge-duration")),
    ).toBe(false);
    expect(fetchAudio).toHaveBeenCalledTimes(2);

    // clearCacheByPrefix clears negative cache entries for that account.
    engine.clearCacheByPrefix("acct-a::");
    await expect(
      engine.playRemoteTrigger({
        playId: "huge-3",
        senderUserId: "@alice:example.org",
        source: makeSource("huge-pcm"),
        cacheKey: "acct-a::huge-pcm",
        receivedAtMs: nowMs,
      }),
    ).rejects.toThrow(/decoded safety limits/i);
    expect(fetchAudio).toHaveBeenCalledTimes(3);

    // 3. Concurrent in-flight cold decodes are capped at maxConcurrentDecodes (2).
    buffersBySource.set(
      sourceTag(makeSource("c1")),
      makeFakeAudioBuffer({ length: 50, numberOfChannels: 2, duration: 1.0 }),
    );
    buffersBySource.set(
      sourceTag(makeSource("c2")),
      makeFakeAudioBuffer({ length: 50, numberOfChannels: 2, duration: 1.0 }),
    );
    const slow1 = deferred<ArrayBuffer>();
    const slow2 = deferred<ArrayBuffer>();
    fetchAudio
      .mockImplementationOnce(() => slow1.promise)
      .mockImplementationOnce(() => slow2.promise);

    const p1 = engine.playRemoteTrigger({
      playId: "c1",
      senderUserId: "@alice:example.org",
      source: makeSource("c1"),
      cacheKey: "k-c1",
      receivedAtMs: nowMs,
    });
    const p2 = engine.playRemoteTrigger({
      playId: "c2",
      senderUserId: "@carol:example.org",
      source: makeSource("c2"),
      cacheKey: "k-c2",
      receivedAtMs: nowMs,
    });
    await expect(
      engine.playRemoteTrigger({
        playId: "c3",
        senderUserId: "@bob:example.org",
        source: makeSource("c3"),
        cacheKey: "k-c3",
        receivedAtMs: nowMs,
      }),
    ).rejects.toThrow(/too many concurrent/i);

    // Coalescing onto an already in-flight key still works without consuming a new slot.
    const p1Coalesced = engine.playRemoteTrigger({
      playId: "c1-dup",
      senderUserId: "@bob:example.org",
      source: makeSource("c1"),
      cacheKey: "k-c1",
      receivedAtMs: nowMs,
    });

    slow1.resolve(encodeTag(sourceTag(makeSource("c1"))));
    slow2.resolve(encodeTag(sourceTag(makeSource("c2"))));
    expect(await p1).toEqual({ status: "playing" });
    expect(await p2).toEqual({ status: "playing" });
    expect(await p1Coalesced).toEqual({ status: "playing" });

    engine.dispose();
  });
});
