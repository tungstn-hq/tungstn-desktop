// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AudioPlaybackService } from "./audio-playback-service";

const audioDeviceServiceMocks = vi.hoisted(() => {
  const listeners = new Set<(deviceId: string) => void>();
  return {
    listeners,
    applyAudioOutputDeviceToAudioContext: vi.fn(async () => true),
    subscribeAudioOutputDeviceChanges: vi.fn((listener: (deviceId: string) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }),
  };
});

vi.mock("@/shared/audio-device-service", () => ({
  applyAudioOutputDeviceToAudioContext:
    audioDeviceServiceMocks.applyAudioOutputDeviceToAudioContext,
  subscribeAudioOutputDeviceChanges:
    audioDeviceServiceMocks.subscribeAudioOutputDeviceChanges,
}));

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

async function waitForCondition(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 40; i += 1) {
    if (condition()) return;
    await Promise.resolve();
  }
  throw new Error("condition was not met");
}

class FakeAudioBufferSourceNode {
  static instances: FakeAudioBufferSourceNode[] = [];

  buffer: AudioBuffer | null = null;
  loop = false;
  onended: (() => void) | null = null;
  started = false;
  stopped = false;
  disconnected = false;

  constructor() {
    FakeAudioBufferSourceNode.instances.push(this);
  }

  connect = vi.fn();

  disconnect = vi.fn(() => {
    this.disconnected = true;
  });

  start = vi.fn(() => {
    this.started = true;
  });

  stop = vi.fn(() => {
    this.stopped = true;
    this.onended?.();
  });
}

class FakeGainNode {
  gain = { value: 0 };
  connect = vi.fn();
  disconnect = vi.fn();
}

class FakeAudioContext {
  static decodeResults: Array<ReturnType<typeof deferred<AudioBuffer>>> = [];
  static decodeCallCount = 0;
  static decodedBuffers: Uint8Array[] = [];

  state: AudioContextState = "running";
  destination = {};

  resume = vi.fn(async () => undefined);

  createBufferSource(): AudioBufferSourceNode {
    return new FakeAudioBufferSourceNode() as unknown as AudioBufferSourceNode;
  }

  createGain(): GainNode {
    return new FakeGainNode() as unknown as GainNode;
  }

  async decodeAudioData(arrayBuffer: ArrayBuffer): Promise<AudioBuffer> {
    FakeAudioContext.decodeCallCount += 1;
    FakeAudioContext.decodedBuffers.push(new Uint8Array(arrayBuffer));
    const next = FakeAudioContext.decodeResults.shift();
    if (!next) return {} as AudioBuffer;
    return next.promise;
  }
}

describe("AudioPlaybackService", () => {
  beforeEach(() => {
    FakeAudioBufferSourceNode.instances = [];
    FakeAudioContext.decodeResults = [];
    FakeAudioContext.decodeCallCount = 0;
    FakeAudioContext.decodedBuffers = [];
    audioDeviceServiceMocks.listeners.clear();
    audioDeviceServiceMocks.applyAudioOutputDeviceToAudioContext.mockClear();
    audioDeviceServiceMocks.subscribeAudioOutputDeviceChanges.mockClear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.stubGlobal("AudioContext", FakeAudioContext);
    vi.stubGlobal("fetch", vi.fn(async () => ({
      arrayBuffer: vi.fn(async () => new ArrayBuffer(8)),
    })));
  });

  it("does not start a stale sound after stop wins the decode race", async () => {
    const decode = deferred<AudioBuffer>();
    FakeAudioContext.decodeResults.push(decode);
    const service = new AudioPlaybackService();

    const playPromise = service.play({
      id: "incoming-call",
      source: "ring-a.ogg",
      volume: 0.7,
      loop: true,
    });
    expect(service.isActive("incoming-call")).toBe(true);
    expect(service.isActive("other-sound")).toBe(false);
    await waitForCondition(() => FakeAudioContext.decodeCallCount === 1);

    await service.stop();
    expect(service.isActive("incoming-call")).toBe(false);
    decode.resolve({} as AudioBuffer);
    await playPromise;

    expect(FakeAudioBufferSourceNode.instances).toHaveLength(0);
    expect(service.isActive()).toBe(false);
  });

  it("lets a newer pending play supersede an older pending play", async () => {
    const firstDecode = deferred<AudioBuffer>();
    const secondDecode = deferred<AudioBuffer>();
    FakeAudioContext.decodeResults.push(firstDecode, secondDecode);
    const service = new AudioPlaybackService();

    const firstPlay = service.play({
      id: "first",
      source: "first.ogg",
      volume: 0.7,
      loop: true,
    });
    const secondPlay = service.play({
      id: "second",
      source: "second.ogg",
      volume: 0.4,
      loop: true,
    });
    await waitForCondition(() => FakeAudioContext.decodeCallCount === 2);

    firstDecode.resolve({} as AudioBuffer);
    await firstPlay;
    expect(FakeAudioBufferSourceNode.instances).toHaveLength(0);

    secondDecode.resolve({} as AudioBuffer);
    await secondPlay;

    expect(FakeAudioBufferSourceNode.instances).toHaveLength(1);
    expect(FakeAudioBufferSourceNode.instances[0]?.started).toBe(true);
    expect(FakeAudioBufferSourceNode.instances[0]?.loop).toBe(true);
    expect(service.isActive("second")).toBe(true);
    expect(service.isActive("first")).toBe(false);
    service.dispose();
  });

  it("re-applies resolved audio output sink on preference and devicechange notifications", async () => {
    const service = new AudioPlaybackService();
    expect(audioDeviceServiceMocks.subscribeAudioOutputDeviceChanges).toHaveBeenCalledTimes(1);

    await service.play({
      id: "notif",
      source: "notif.ogg",
      volume: 0.8,
    });
    expect(audioDeviceServiceMocks.applyAudioOutputDeviceToAudioContext).toHaveBeenCalledTimes(1);

    for (const listener of audioDeviceServiceMocks.listeners) {
      listener("linux-webrtc-output-abc");
    }
    expect(audioDeviceServiceMocks.applyAudioOutputDeviceToAudioContext).toHaveBeenCalledTimes(2);
    expect(audioDeviceServiceMocks.applyAudioOutputDeviceToAudioContext).toHaveBeenLastCalledWith(
      expect.any(FakeAudioContext),
      "linux-webrtc-output-abc",
    );

    service.dispose();
    expect(audioDeviceServiceMocks.listeners.size).toBe(0);
  });

  it("decodes base64 data: audio URLs directly without calling fetch", async () => {
    const fetchMock = vi.fn(() => {
      throw new Error("fetch must not be called for data: audio URLs");
    });
    vi.stubGlobal("fetch", fetchMock);
    const service = new AudioPlaybackService();

    // "OggS" in base64 is "T2dnUw=="
    await service.play({
      id: "custom-notif",
      source: "data:audio/ogg;base64,T2dnUw==",
      volume: 0.9,
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(FakeAudioContext.decodeCallCount).toBe(1);
    expect(Array.from(FakeAudioContext.decodedBuffers[0] ?? [])).toEqual([0x4f, 0x67, 0x67, 0x53]);
    expect(FakeAudioBufferSourceNode.instances).toHaveLength(1);
    expect(FakeAudioBufferSourceNode.instances[0]?.started).toBe(true);
    service.dispose();
  });
});
