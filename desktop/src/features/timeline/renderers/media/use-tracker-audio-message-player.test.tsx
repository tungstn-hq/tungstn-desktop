// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChiptuneJsPlayer, ChiptuneMetadata } from "./tracker-audio-playback";
import {
  useTrackerAudioMessagePlayer,
  type TrackerAudioMessagePlayer,
} from "./use-tracker-audio-message-player";

const mocks = vi.hoisted(() => ({
  applyAudioOutputDeviceToAudioContext: vi.fn(),
  canUseTrackerPlayback: vi.fn(),
  fetchPlayableMediaBytes: vi.fn(),
  getAudioContextConstructor: vi.fn(),
  loadChiptuneModule: vi.fn(),
  subscribePreferredAudioOutputDeviceChange: vi.fn(),
  useMediaDownload: vi.fn(),
}));

vi.mock("@/shared/audio-device-service", () => ({
  applyAudioOutputDeviceToAudioContext: (...args: unknown[]) =>
    mocks.applyAudioOutputDeviceToAudioContext(...args),
  subscribePreferredAudioOutputDeviceChange: (...args: unknown[]) =>
    mocks.subscribePreferredAudioOutputDeviceChange(...args),
}));

vi.mock("./media-download-service", () => ({
  fetchPlayableMediaBytes: (...args: unknown[]) => mocks.fetchPlayableMediaBytes(...args),
}));

vi.mock("./use-media-download", () => ({
  useMediaDownload: (...args: unknown[]) => mocks.useMediaDownload(...args),
}));

vi.mock("./tracker-audio-playback", async () => {
  const actual = await vi.importActual<typeof import("./tracker-audio-playback")>(
    "./tracker-audio-playback",
  );
  return {
    ...actual,
    canUseTrackerPlayback: () => mocks.canUseTrackerPlayback(),
    getAudioContextConstructor: () => mocks.getAudioContextConstructor(),
    loadChiptuneModule: () => mocks.loadChiptuneModule(),
  };
});

interface MockAudioContextInstance {
  state: AudioContextState;
  destination: AudioDestinationNode;
  resume: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
}

interface MockPlayerInstance extends ChiptuneJsPlayer {
  triggerInitialized: () => void;
  triggerMetadata: (metadata: ChiptuneMetadata) => void;
  triggerProgress: (pos: number) => void;
  triggerEnded: () => void;
  triggerError: (error: unknown) => void;
  connectSpy: ReturnType<typeof vi.fn>;
  pauseSpy: ReturnType<typeof vi.fn>;
  playSpy: ReturnType<typeof vi.fn>;
  seekSpy: ReturnType<typeof vi.fn>;
  setRepeatCountSpy: ReturnType<typeof vi.fn>;
  setVolSpy: ReturnType<typeof vi.fn>;
  stopSpy: ReturnType<typeof vi.fn>;
  unpauseSpy: ReturnType<typeof vi.fn>;
}

function createMockPlayer(context: AudioContext): MockPlayerInstance {
  let initializedHandler: (() => void) | null = null;
  let metadataHandler: ((metadata: ChiptuneMetadata) => void) | null = null;
  let progressHandler: ((progress: { pos?: number }) => void) | null = null;
  let endedHandler: (() => void) | null = null;
  let errorHandler: ((error: unknown) => void) | null = null;

  const connectSpy = vi.fn();
  const pauseSpy = vi.fn();
  const playSpy = vi.fn();
  const seekSpy = vi.fn();
  const setRepeatCountSpy = vi.fn();
  const setVolSpy = vi.fn();
  const stopSpy = vi.fn();
  const unpauseSpy = vi.fn();

  return {
    context,
    gain: { connect: connectSpy } as unknown as GainNode,
    onInitialized: (handler) => {
      initializedHandler = handler;
    },
    onMetadata: (handler) => {
      metadataHandler = handler;
    },
    onProgress: (handler) => {
      progressHandler = handler;
    },
    onEnded: (handler) => {
      endedHandler = handler;
    },
    onError: (handler) => {
      errorHandler = handler;
    },
    pause: pauseSpy,
    play: playSpy,
    seek: seekSpy,
    setRepeatCount: setRepeatCountSpy,
    setVol: setVolSpy,
    stop: stopSpy,
    unpause: unpauseSpy,
    connectSpy,
    pauseSpy,
    playSpy,
    seekSpy,
    setRepeatCountSpy,
    setVolSpy,
    stopSpy,
    unpauseSpy,
    triggerInitialized: () => initializedHandler?.(),
    triggerMetadata: (metadata) => metadataHandler?.(metadata),
    triggerProgress: (pos) => progressHandler?.({ pos }),
    triggerEnded: () => endedHandler?.(),
    triggerError: (error) => errorHandler?.(error),
  };
}

describe("useTrackerAudioMessagePlayer lifecycle cleanup", () => {
  let container: HTMLDivElement;
  let root: Root;
  let latest: TrackerAudioMessagePlayer | null;
  let createdContexts: MockAudioContextInstance[];
  let createdPlayers: MockPlayerInstance[];

  function Harness() {
    latest = useTrackerAudioMessagePlayer({
      clientId: "client-1",
      filename: "song.xm",
      size: 4096,
      url: "mxc://example.org/song",
    });
    return null;
  }

  beforeEach(() => {
    vi.resetAllMocks();
    latest = null;
    createdContexts = [];
    createdPlayers = [];

    mocks.canUseTrackerPlayback.mockReturnValue(true);
    mocks.subscribePreferredAudioOutputDeviceChange.mockReturnValue(() => undefined);
    mocks.applyAudioOutputDeviceToAudioContext.mockResolvedValue(true);
    mocks.useMediaDownload.mockReturnValue({
      downloadStatus: {
        downloaded: false,
        downloadedAt: null,
        filename: null,
        localUrl: null,
        size: null,
      },
      mediaKey: "client-1~sha256:" + "a".repeat(64),
      statusReady: true,
    });

    const MockAudioContext = vi.fn(function MockAudioContextCtor(this: MockAudioContextInstance) {
      this.state = "running";
      this.destination = {} as AudioDestinationNode;
      this.resume = vi.fn().mockResolvedValue(undefined);
      this.close = vi.fn().mockImplementation(() => {
        this.state = "closed";
        return Promise.resolve();
      });
      createdContexts.push(this);
    });
    mocks.getAudioContextConstructor.mockReturnValue(MockAudioContext);

    const MockChiptuneJsPlayer = vi.fn(function MockPlayerCtor(config?: { context?: AudioContext }) {
      const player = createMockPlayer(config!.context!);
      createdPlayers.push(player);
      return player;
    });
    mocks.loadChiptuneModule.mockResolvedValue({ ChiptuneJsPlayer: MockChiptuneJsPlayer });
    mocks.fetchPlayableMediaBytes.mockResolvedValue({
      bytes: new Uint8Array([1, 2, 3, 4]).buffer,
      mimeType: "audio/x-xm",
    });

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
  });

  it("does not construct AudioContext or call player.play() when unmounted mid-fetch", async () => {
    let resolveBytes!: (value: { bytes: ArrayBuffer; mimeType: string }) => void;
    mocks.fetchPlayableMediaBytes.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveBytes = resolve;
      }),
    );

    await act(async () => {
      root.render(createElement(Harness));
    });

    await act(async () => {
      latest?.handleTogglePlayback();
      await Promise.resolve();
    });

    await act(async () => {
      root.unmount();
    });

    await act(async () => {
      resolveBytes({ bytes: new Uint8Array([9, 8, 7]).buffer, mimeType: "audio/x-xm" });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(createdContexts).toHaveLength(0);
    expect(createdPlayers).toHaveLength(0);
  });

  it("closes AudioContext, stops player, clears init timeout, and never calls play() when unmounted mid-onInitialized", async () => {
    vi.useFakeTimers();

    await act(async () => {
      root.render(createElement(Harness));
    });

    await act(async () => {
      latest?.handleTogglePlayback();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(createdContexts).toHaveLength(1);
    expect(createdPlayers).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(1);

    await act(async () => {
      root.unmount();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(vi.getTimerCount()).toBe(0);
    expect(createdPlayers[0]?.stopSpy).toHaveBeenCalledTimes(1);
    expect(createdContexts[0]?.close).toHaveBeenCalledTimes(1);
    expect(createdPlayers[0]?.playSpy).not.toHaveBeenCalled();

    // Late onInitialized firing after unmount must not start playback.
    await act(async () => {
      createdPlayers[0]?.triggerInitialized();
      await Promise.resolve();
    });
    expect(createdPlayers[0]?.playSpy).not.toHaveBeenCalled();
  });

  it("closes AudioContext and stops player on onEnded and onError, then cleanly starts fresh playback on next Play", async () => {
    await act(async () => {
      root.render(createElement(Harness));
    });

    // First play -> reaches playing state.
    await act(async () => {
      latest?.handleTogglePlayback();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(createdPlayers).toHaveLength(1);
    expect(createdContexts).toHaveLength(1);

    await act(async () => {
      createdPlayers[0]?.triggerInitialized();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(createdPlayers[0]?.playSpy).toHaveBeenCalledTimes(1);
    expect(latest?.isPlaying).toBe(true);

    // Pause, unpause, seek, loop, and volume remain functional while active.
    await act(async () => {
      createdPlayers[0]?.triggerMetadata({ dur: 60, title: "Test Track" });
      latest?.handleTogglePlayback();
    });
    expect(createdPlayers[0]?.pauseSpy).toHaveBeenCalledTimes(1);
    expect(latest?.isPlaying).toBe(false);

    await act(async () => {
      latest?.handleTogglePlayback();
      latest?.handleSeekChange([15]);
      latest?.handleToggleLoop();
      latest?.handleVolumeChange([0.5]);
    });
    expect(createdPlayers[0]?.unpauseSpy).toHaveBeenCalledTimes(1);
    expect(createdPlayers[0]?.seekSpy).toHaveBeenCalledWith(15);
    expect(createdPlayers[0]?.setRepeatCountSpy).toHaveBeenLastCalledWith(-1);
    expect(createdPlayers[0]?.setVolSpy).toHaveBeenLastCalledWith(0.5);

    // onEnded stops player and closes AudioContext.
    await act(async () => {
      createdPlayers[0]?.triggerEnded();
    });
    expect(createdPlayers[0]?.stopSpy).toHaveBeenCalledTimes(1);
    expect(createdContexts[0]?.close).toHaveBeenCalledTimes(1);
    expect(latest?.isPlaying).toBe(false);
    expect(latest?.loadFailed).toBe(false);

    // Clicking Play again starts a fresh AudioContext and ChiptuneJsPlayer.
    await act(async () => {
      latest?.handleTogglePlayback();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(createdContexts).toHaveLength(2);
    expect(createdPlayers).toHaveLength(2);

    await act(async () => {
      createdPlayers[1]?.triggerInitialized();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(createdPlayers[1]?.playSpy).toHaveBeenCalledTimes(1);
    expect(latest?.isPlaying).toBe(true);

    // onError stops player, closes AudioContext, and marks loadFailed.
    await act(async () => {
      createdPlayers[1]?.triggerError(new Error("decode failed"));
    });
    expect(createdPlayers[1]?.stopSpy).toHaveBeenCalledTimes(1);
    expect(createdContexts[1]?.close).toHaveBeenCalledTimes(1);
    expect(latest?.isPlaying).toBe(false);
    expect(latest?.loadFailed).toBe(true);

    // Clicking Play again recovers cleanly from onError.
    await act(async () => {
      latest?.handleTogglePlayback();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      createdPlayers[2]?.triggerInitialized();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(createdContexts).toHaveLength(3);
    expect(createdPlayers).toHaveLength(3);
    expect(createdPlayers[2]?.playSpy).toHaveBeenCalledTimes(1);
    expect(latest?.isPlaying).toBe(true);
    expect(latest?.loadFailed).toBe(false);
  });
});
