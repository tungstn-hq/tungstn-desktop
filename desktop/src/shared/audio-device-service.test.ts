// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type ChromiumMediaDeviceLike,
  type NativeAudioOutputDevice,
  SYSTEM_DEFAULT_AUDIO_DEVICE_ID,
  applyAudioOutputDeviceToAudioContext,
  getCachedNativeAudioOutputs,
  resolveChromiumAudioOutputSinkId,
  setPreferredAudioOutputDeviceId,
  subscribeAudioOutputDeviceChanges,
  updateCachedNativeAudioOutputs,
} from "./audio-device-service";
import { AudioPlaybackService } from "./audio-playback-service";

const voipBridgeMocks = vi.hoisted(() => ({
  getNativeVoiceAudioDevices: vi.fn(),
}));

vi.mock("@/core/bridge/voip", () => ({
  getNativeVoiceAudioDevices: voipBridgeMocks.getNativeVoiceAudioDevices,
}));

function makeMediaDevice(
  deviceId: string,
  label: string,
  kind: MediaDeviceKind = "audiooutput",
): ChromiumMediaDeviceLike {
  return { deviceId, label, kind };
}

class FakeMediaDevices extends EventTarget {
  enumerateDevices = vi.fn<() => Promise<MediaDeviceInfo[]>>();
}

class FakeSinkAudioBufferSourceNode {
  buffer: AudioBuffer | null = null;
  loop = false;
  onended: (() => void) | null = null;
  connect = vi.fn();
  disconnect = vi.fn();
  start = vi.fn();
  stop = vi.fn(() => {
    this.onended?.();
  });
}

class FakeSinkGainNode {
  gain = { value: 0 };
  connect = vi.fn();
  disconnect = vi.fn();
}

class FakeSinkAudioContext {
  static instances: FakeSinkAudioContext[] = [];
  state: AudioContextState = "running";
  destination = {};
  resume = vi.fn(async () => undefined);
  setSinkId = vi.fn(async (_sinkId: string) => undefined);

  constructor() {
    FakeSinkAudioContext.instances.push(this);
  }

  createBufferSource(): AudioBufferSourceNode {
    return new FakeSinkAudioBufferSourceNode() as unknown as AudioBufferSourceNode;
  }

  createGain(): GainNode {
    return new FakeSinkGainNode() as unknown as GainNode;
  }

  async decodeAudioData(): Promise<AudioBuffer> {
    return {} as AudioBuffer;
  }
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
}

describe("resolveChromiumAudioOutputSinkId", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    updateCachedNativeAudioOutputs([]);
    setPreferredAudioOutputDeviceId(SYSTEM_DEFAULT_AUDIO_DEVICE_ID);
    FakeSinkAudioContext.instances = [];
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    updateCachedNativeAudioOutputs([]);
    setPreferredAudioOutputDeviceId(SYSTEM_DEFAULT_AUDIO_DEVICE_ID);
  });

  it("maps system default device IDs directly to empty sink ID without enumerating", async () => {
    const enumerate = vi.fn(async () => [
      makeMediaDevice("hmac-1", "Speakers"),
    ]);

    expect(await resolveChromiumAudioOutputSinkId("default", [], enumerate)).toBe("");
    expect(await resolveChromiumAudioOutputSinkId("", [], enumerate)).toBe("");
    expect(await resolveChromiumAudioOutputSinkId("index:0", [], enumerate)).toBe("");
    expect(await resolveChromiumAudioOutputSinkId("DEFAULT", [], enumerate)).toBe("");
    expect(enumerate).not.toHaveBeenCalled();
  });

  it("resolves Linux synthetic output IDs by native label to Chromium HMAC deviceId", async () => {
    const linuxId = `linux-webrtc-output-${"a1b2c3d4".repeat(8)}`;
    const nativeOutputs: NativeAudioOutputDevice[] = [
      { id: "index:0", name: "default: Steinberg UR44C Pro" },
      { id: linuxId, name: "Steinberg UR44C Pro" },
    ];
    const enumerate = vi.fn(async () => [
      makeMediaDevice("default", "Default - Steinberg UR44C Pro"),
      makeMediaDevice("chromium-hmac-mic", "Steinberg UR44C Pro", "audioinput"),
      makeMediaDevice("chromium-hmac-speaker-42", "Steinberg UR44C Pro"),
    ]);

    const resolved = await resolveChromiumAudioOutputSinkId(
      linuxId,
      nativeOutputs,
      enumerate,
    );
    expect(resolved).toBe("chromium-hmac-speaker-42");
  });

  it("resolves Windows WASAPI GUIDs across Default and Communications prefixes while ignoring pseudo-IDs", async () => {
    const wasapiGuid = "{0.0.0.00000000}.{12345678-1234-1234-1234-123456789abc}";
    const nativeOutputs: NativeAudioOutputDevice[] = [
      { id: wasapiGuid, name: "Headphones (USB)" },
    ];

    const withPrefixedRealDevice = vi.fn(async () => [
      makeMediaDevice("default", "Default - Headphones (USB)"),
      makeMediaDevice("communications", "Communications - Headphones (USB)"),
      makeMediaDevice("win-hmac-real-1", "Default -   Headphones (USB)"),
    ]);

    expect(
      await resolveChromiumAudioOutputSinkId(
        wasapiGuid,
        nativeOutputs,
        withPrefixedRealDevice,
      ),
    ).toBe("win-hmac-real-1");

    const withCommunicationsPrefix = vi.fn(async () => [
      makeMediaDevice("default", "Default - Headphones (USB)"),
      makeMediaDevice("communications", "Communications - Headphones (USB)"),
      makeMediaDevice(
        "win-hmac-real-2",
        "Default - Communications - Headphones   (USB)",
      ),
    ]);

    expect(
      await resolveChromiumAudioOutputSinkId(
        wasapiGuid,
        nativeOutputs,
        withCommunicationsPrefix,
      ),
    ).toBe("win-hmac-real-2");
  });

  it("resolves macOS CoreAudio UIDs by label and falls back gracefully on empty-label TCC denial", async () => {
    const coreAudioBuiltIn = "BuiltInSpeakerDevice";
    const coreAudioUsb = "AppleUSBAudioEngine:Focusrite:Scarlett 2i2:1234:1";
    const nativeOutputs: NativeAudioOutputDevice[] = [
      { id: coreAudioBuiltIn, name: "MacBook Pro Speakers" },
      { id: coreAudioUsb, name: "Scarlett 2i2 USB" },
    ];

    const enumerateLabeled = vi.fn(async () => [
      makeMediaDevice("default", "Default - MacBook Pro Speakers"),
      makeMediaDevice("mac-hmac-builtin", "MacBook Pro Speakers"),
      makeMediaDevice("mac-hmac-scarlett", "Scarlett 2i2 USB"),
    ]);

    expect(
      await resolveChromiumAudioOutputSinkId(
        coreAudioBuiltIn,
        nativeOutputs,
        enumerateLabeled,
      ),
    ).toBe("mac-hmac-builtin");
    expect(
      await resolveChromiumAudioOutputSinkId(
        coreAudioUsb,
        nativeOutputs,
        enumerateLabeled,
      ),
    ).toBe("mac-hmac-scarlett");

    const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => undefined);
    const enumeratePreTcc = vi.fn(async () => [
      makeMediaDevice("default", ""),
      makeMediaDevice("mac-hmac-builtin", ""),
      makeMediaDevice("mac-hmac-scarlett", ""),
    ]);

    await expect(
      resolveChromiumAudioOutputSinkId(
        coreAudioUsb,
        nativeOutputs,
        enumeratePreTcc,
      ),
    ).resolves.toBe("");
    expect(debugSpy).toHaveBeenCalled();
  });

  it("breaks ties for duplicate output labels by relative occurrence index with safe fallback", async () => {
    const nativeOutputs: NativeAudioOutputDevice[] = [
      { id: "default", name: "USB Audio DAC" },
      { id: "native-dac-0", name: "USB Audio DAC" },
      { id: "native-dac-1", name: "USB Audio DAC" },
      { id: "native-dac-2", name: "USB Audio DAC" },
    ];
    const enumerate = vi.fn(async () => [
      makeMediaDevice("default", "Default - USB Audio DAC"),
      makeMediaDevice("chromium-dac-first", "USB Audio DAC"),
      makeMediaDevice("chromium-dac-second", "USB Audio DAC"),
    ]);

    expect(
      await resolveChromiumAudioOutputSinkId("native-dac-0", nativeOutputs, enumerate),
    ).toBe("chromium-dac-first");
    expect(
      await resolveChromiumAudioOutputSinkId("native-dac-1", nativeOutputs, enumerate),
    ).toBe("chromium-dac-second");
    expect(
      await resolveChromiumAudioOutputSinkId("native-dac-2", nativeOutputs, enumerate),
    ).toBe("chromium-dac-first");
  });

  it("passes through exact Chromium deviceId matches directly", async () => {
    const enumerate = vi.fn(async () => [
      makeMediaDevice("chromium-exact-id-99", "Studio Monitors"),
    ]);

    const resolved = await resolveChromiumAudioOutputSinkId(
      "chromium-exact-id-99",
      [],
      enumerate,
    );
    expect(resolved).toBe("chromium-exact-id-99");
    expect(voipBridgeMocks.getNativeVoiceAudioDevices).not.toHaveBeenCalled();
  });

  it("lazily fetches native audio outputs when cache is empty and falls back cleanly on errors", async () => {
    voipBridgeMocks.getNativeVoiceAudioDevices.mockResolvedValueOnce([
      { id: "native-mic-1", name: "Desk Mic", kind: "input" },
      { id: "native-out-1", name: "Studio Headphones", kind: "output" },
    ]);
    const enumerate = vi.fn(async () => [
      makeMediaDevice("chromium-studio-hp", "Studio Headphones"),
    ]);

    const resolved = await resolveChromiumAudioOutputSinkId(
      "native-out-1",
      undefined,
      enumerate,
    );
    expect(resolved).toBe("chromium-studio-hp");
    expect(voipBridgeMocks.getNativeVoiceAudioDevices).toHaveBeenCalledTimes(1);
    expect(getCachedNativeAudioOutputs()).toEqual([
      { id: "native-out-1", name: "Studio Headphones" },
    ]);

    const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => undefined);
    const throwingEnumerate = vi.fn(async () => {
      throw new Error("device enumeration blocked");
    });
    await expect(
      resolveChromiumAudioOutputSinkId("native-out-1", undefined, throwingEnumerate),
    ).resolves.toBe("");
    expect(debugSpy).toHaveBeenCalled();
  });

  it("re-resolves AudioContext.setSinkId in AudioPlaybackService on devicechange and invalidates native cache", async () => {
    const fakeMediaDevices = new FakeMediaDevices();
    let chromiumOutputs: MediaDeviceInfo[] = [
      makeMediaDevice("chromium-hp-v1", "USB Headset") as MediaDeviceInfo,
    ];
    fakeMediaDevices.enumerateDevices.mockImplementation(async () => chromiumOutputs);

    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: fakeMediaDevices,
    });
    vi.stubGlobal("AudioContext", FakeSinkAudioContext);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        arrayBuffer: vi.fn(async () => new ArrayBuffer(8)),
      })),
    );

    const nativeId = "{0.0.0.00000000}.{headset-guid}";
    voipBridgeMocks.getNativeVoiceAudioDevices
      .mockResolvedValueOnce([
        { id: nativeId, name: "USB Headset", kind: "output" },
      ])
      .mockResolvedValueOnce([
        { id: nativeId, name: "USB Headset", kind: "output" },
      ]);

    setPreferredAudioOutputDeviceId(nativeId);

    const playbackService = new AudioPlaybackService();
    await playbackService.play({
      id: "cue",
      source: "cue.ogg",
      volume: 0.6,
    });

    const context = FakeSinkAudioContext.instances[0]!;
    expect(context.setSinkId).toHaveBeenCalledWith("chromium-hp-v1");

    // Simulate OS audio graph reconnect where Chromium issues a new sink ID.
    chromiumOutputs = [
      makeMediaDevice("chromium-hp-v2", "Default - USB Headset") as MediaDeviceInfo,
    ];
    const changeEvents: string[] = [];
    const unsubscribe = subscribeAudioOutputDeviceChanges((deviceId) => {
      changeEvents.push(deviceId);
    });

    fakeMediaDevices.dispatchEvent(new Event("devicechange"));
    await flushMicrotasks();

    expect(changeEvents).toEqual([nativeId]);
    expect(context.setSinkId).toHaveBeenLastCalledWith("chromium-hp-v2");
    expect(voipBridgeMocks.getNativeVoiceAudioDevices).toHaveBeenCalledTimes(2);

    unsubscribe();
    playbackService.dispose();
  });

  it("maps duplicate native labels 1-to-1 when one Chromium output has a Default/Communications prefix", async () => {
    const nativeOutputs: NativeAudioOutputDevice[] = [
      { id: "native-dac-0", name: "USB Audio DAC" },
      { id: "native-dac-1", name: "USB Audio DAC" },
    ];
    const enumerate = vi.fn(async () => [
      makeMediaDevice("default", "Default - USB Audio DAC"),
      makeMediaDevice("chromium-dac-0", "Default - USB Audio DAC"),
      makeMediaDevice("chromium-dac-1", "USB Audio DAC"),
    ]);

    expect(
      await resolveChromiumAudioOutputSinkId("native-dac-0", nativeOutputs, enumerate),
    ).toBe("chromium-dac-0");
    expect(
      await resolveChromiumAudioOutputSinkId("native-dac-1", nativeOutputs, enumerate),
    ).toBe("chromium-dac-1");
  });

  it("prevents slower earlier setSinkId calls from overwriting a newer default switch", async () => {
    let resolveSlowEnumerate!: (devices: MediaDeviceInfo[]) => void;
    const slowEnumerate = new Promise<MediaDeviceInfo[]>((resolve) => {
      resolveSlowEnumerate = resolve;
    });
    const fakeMediaDevices = new FakeMediaDevices();
    fakeMediaDevices.enumerateDevices.mockImplementationOnce(() => slowEnumerate);

    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: fakeMediaDevices,
    });
    updateCachedNativeAudioOutputs([
      { id: "native-slow-dac", name: "Slow USB DAC" },
    ]);

    const context = new FakeSinkAudioContext();

    // Start slow non-default sink switch, then rapidly switch to system default before enumeration resolves.
    const slowApply = applyAudioOutputDeviceToAudioContext(
      context as unknown as AudioContext,
      "native-slow-dac",
    );
    const fastDefaultApply = applyAudioOutputDeviceToAudioContext(
      context as unknown as AudioContext,
      SYSTEM_DEFAULT_AUDIO_DEVICE_ID,
    );

    expect(await fastDefaultApply).toBe(true);
    expect(context.setSinkId).toHaveBeenCalledTimes(1);
    expect(context.setSinkId).toHaveBeenLastCalledWith("");

    resolveSlowEnumerate([
      makeMediaDevice("chromium-slow-dac", "Slow USB DAC") as MediaDeviceInfo,
    ]);
    expect(await slowApply).toBe(false);
    expect(context.setSinkId).toHaveBeenCalledTimes(1);
    expect(context.setSinkId).toHaveBeenLastCalledWith("");
  });

  it("applies resolved Chromium sink ID directly via applyAudioOutputDeviceToAudioContext", async () => {
    const fakeMediaDevices = new FakeMediaDevices();
    fakeMediaDevices.enumerateDevices.mockResolvedValue([
      makeMediaDevice("chromium-dac-9", "Desk DAC") as MediaDeviceInfo,
    ]);
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: fakeMediaDevices,
    });

    updateCachedNativeAudioOutputs([{ id: "native-dac-9", name: "Desk DAC" }]);
    const context = new FakeSinkAudioContext();

    const applied = await applyAudioOutputDeviceToAudioContext(
      context as unknown as AudioContext,
      "native-dac-9",
    );
    expect(applied).toBe(true);
    expect(context.setSinkId).toHaveBeenCalledWith("chromium-dac-9");
  });
});
