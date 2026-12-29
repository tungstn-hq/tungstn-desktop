import { afterEach, describe, expect, it, vi } from "vitest";
import type { BrowserWindow } from "electron";

const electronMocks = vi.hoisted(() => ({
  getGPUInfo: vi.fn<() => Promise<unknown>>(async () => ({})),
  importSharedTexture: vi.fn(),
  sendSharedTexture: vi.fn<
    (target?: unknown, metadata?: { frameId: string }) => Promise<void>
  >(async () => undefined),
  ipcOn: vi.fn(),
  ipcRemoveListener: vi.fn(),
}));

vi.mock("electron", () => ({
  app: {
    getGPUInfo: electronMocks.getGPUInfo,
    isPackaged: true,
  },
  ipcMain: {
    on: electronMocks.ipcOn,
    removeListener: electronMocks.ipcRemoveListener,
  },
  sharedTexture: {
    importSharedTexture: electronMocks.importSharedTexture,
    sendSharedTexture: electronMocks.sendSharedTexture,
  },
}));

import {
  BoundedPresentationPump,
  NativeVideoPresentationService,
  activeGpuIdentity,
  isImportableNativeFrame,
  linuxColorSpace,
  type NativePresentationFrame,
  type PresentationPumpItem,
} from "./native-video-presentation";
import { adjustRemainingRenderLead, formatPixelFormatFourcc } from "./native-video-presentation-metadata";

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function nativeFrame(
  overrides: Partial<NativePresentationFrame> = {},
): NativePresentationFrame {
  return {
    deadlineFallback: false,
    decodeOutputEpochUs: 1_700_000_000_000_000,
    decodeOutputMonotonicUs: 1_000_000,
    decodeOutputWebrtcClockUs: 900_000,
    frameToken: "1",
    height: 1_080,
    ioSurface: Buffer.alloc(8),
    platform: "macos",
    formatNamespace: "corevideo",
    nativeBridgeElapsedUs: 1_000,
    nativeReceiveMonotonicUs: 1_001_000,
    pixelFormat: "nv12",
    preparationDurationUs: 750,
    preparationPath: "native-pixel-transfer",
    presentationEpoch: "1",
    protocolVersion: 8,
    remainingRenderLeadUs: 10_000,
    renderDeadlineEpochUs: 1_700_000_000_010_000,
    renderLeadUs: 10_000,
    rotationDegrees: 0,
    sourcePixelFormat: 0x3432_3066,
    surfacePixelFormat: 0x3432_3076,
    trackId: "TR_screen",
    visibleHeight: 1_080,
    visibleWidth: 1_920,
    visibleX: 0,
    visibleY: 0,
    webrtcRenderDeadlineUs: 910_000,
    width: 1_920,
    zeroCpuReadback: true,
    ...overrides,
  };
}

interface TestItem extends PresentationPumpItem {
  dispose: ReturnType<typeof vi.fn<() => void>>;
  id: number;
}

function item(id: number, signature = "epoch:1920x1080:nv12"): TestItem {
  return {
    disposalTransferred: false,
    id,
    signature,
    dispose: vi.fn<() => void>(),
  };
}

describe("BoundedPresentationPump", () => {
  it("keeps two sends in flight and only the newest pending item", async () => {
    const firstSend = deferred();
    const secondSend = deferred();
    const delivered: number[] = [];
    const pump = new BoundedPresentationPump<TestItem>(async (value) => {
      delivered.push(value.id);
      if (value.id === 1) await firstSend.promise;
      if (value.id === 2) await secondSend.promise;
    });
    const first = item(1);
    const second = item(2);
    const replaced = item(3);
    const newest = item(4);

    pump.submit(first);
    pump.submit(second);
    pump.submit(replaced);
    pump.submit(newest);

    expect(delivered).toEqual([1, 2]);
    expect(replaced.dispose).toHaveBeenCalledOnce();
    secondSend.resolve();
    await vi.waitFor(() => expect(delivered).toEqual([1, 2, 4]));
    expect(second.dispose).toHaveBeenCalledOnce();
    firstSend.resolve();
    await vi.waitFor(() => expect(first.dispose).toHaveBeenCalledOnce());
  });

  it("drains the old signature before delivering a replacement", async () => {
    const oldSend = deferred();
    const delivered: number[] = [];
    const pump = new BoundedPresentationPump<TestItem>(async (value) => {
      delivered.push(value.id);
      if (value.id === 1) await oldSend.promise;
    });
    const old = item(1, "epoch-1:1920x1080:nv12");
    const staleReplacement = item(2, "epoch-2:1920x1080:nv12");
    const newest = item(3, "epoch-2:1920x1080:nv12");

    pump.submit(old);
    pump.submit(staleReplacement);
    pump.submit(newest);

    expect(delivered).toEqual([1]);
    expect(staleReplacement.dispose).toHaveBeenCalledOnce();
    oldSend.resolve();
    await vi.waitFor(() => expect(delivered).toEqual([1, 3]));
  });

  it("releases pending and future items after close", () => {
    const stalled = deferred();
    const pump = new BoundedPresentationPump<TestItem>(
      () => stalled.promise,
      () => undefined,
      1,
    );
    const first = item(1);
    const pending = item(2);
    const afterClose = item(3);
    pump.submit(first);
    pump.submit(pending);
    pump.close();
    pump.submit(afterClose);
    expect(pending.dispose).toHaveBeenCalledOnce();
    expect(afterClose.dispose).toHaveBeenCalledOnce();
  });
});

describe("adjustRemainingRenderLead", () => {
  it("subtracts measured Electron transport time", () => {
    expect(adjustRemainingRenderLead(150_000, 32_000)).toEqual({
      fallback: false,
      remainingUs: 118_000,
    });
  });

  it("falls back for expired or invalid leads", () => {
    expect(adjustRemainingRenderLead(10_000, 12_000)).toEqual({
      fallback: true,
      remainingUs: 0,
    });
    expect(adjustRemainingRenderLead(5_000_001, 0)).toEqual({
      fallback: true,
      remainingUs: 0,
    });
  });
});

describe("native IOSurface import contract", () => {
  it("accepts a normalized 420f-to-420v frame", () => {
    expect(isImportableNativeFrame(nativeFrame())).toBe(true);
  });

  it("rejects a 420f IOSurface advertised as Electron NV12", () => {
    expect(isImportableNativeFrame(nativeFrame({
      surfacePixelFormat: 0x3432_3066,
    }))).toBe(false);
  });

  it("keeps direct 420v import zero-copy", () => {
    expect(isImportableNativeFrame(nativeFrame({
      preparationDurationUs: 0,
      preparationPath: "direct",
      sourcePixelFormat: 0x3432_3076,
    }))).toBe(true);
  });
});


describe("Linux presentation contract", () => {
  const linuxFrame = (overrides: Partial<NativePresentationFrame> = {}) => nativeFrame({
    platform: "linux", formatNamespace: "drm", ioSurface: undefined,
    surfacePixelFormat: 0x3231_564e, sourcePixelFormat: 0x3231_564e,
    preparationPath: "direct", frameToken: "9007199254740999:12",
    nativePixmap: { modifier: "144115188080057091", supportsZeroCopyWebGpuImport: false,
      planes: [{ fd: 12, stride: 2048, offset: 0, size: 3342336 },
        { fd: 13, stride: 2048, offset: 2228224, size: 3342336 }] },
    ...overrides,
  });

  it("preserves modifiers outside JavaScript's exact integer range and separates DRM from CoreVideo", () => {
    expect(isImportableNativeFrame(linuxFrame())).toBe(true);
    expect(isImportableNativeFrame(linuxFrame({ formatNamespace: "corevideo" }))).toBe(false);
    expect(isImportableNativeFrame(linuxFrame({ surfacePixelFormat: 0x3432_3076 }))).toBe(false);
    const invalid = linuxFrame();
    invalid.nativePixmap!.modifier = "18446744073709551616";
    expect(isImportableNativeFrame(invalid)).toBe(false);
  });

  it("rejects truncated CPU pixels and a CPU frame mislabeled as a GPU surface", () => {
    const frame = linuxFrame({ width: 3, height: 3, visibleWidth: 3, visibleHeight: 3,
      pixelFormat: "i420", surfacePixelFormat: 0x3231_5559, nativePixmap: undefined,
      preparationPath: "cpu-readback", zeroCpuReadback: false, pixels: Buffer.alloc(17) });
    expect(isImportableNativeFrame(frame)).toBe(true);
    expect(isImportableNativeFrame({ ...frame, pixels: Buffer.alloc(16) })).toBe(false);
    expect(isImportableNativeFrame({ ...frame, zeroCpuReadback: true })).toBe(false);
  });

  it("imports NV12 with its YUV matrix and preserves full versus limited range", () => {
    const frame = linuxFrame({ color: { primaries: 1, transfer: 1, matrix: 1, fullRange: false } });
    expect(linuxColorSpace(frame)).toEqual({ primaries: "bt709", transfer: "bt709", matrix: "bt709", range: "limited" });
    expect(linuxColorSpace({ ...frame, color: { ...frame.color!, fullRange: true } }).range).toBe("full");
    expect(linuxColorSpace(linuxFrame({ color: undefined })).matrix).not.toBe("rgb");
  });
});

it("reports only an unambiguous active GPU identity", () => {
  expect(activeGpuIdentity({ gpuDevice: [{ active: true, vendorId: 0x1002, deviceId: 0x7550 }] })).toBe("pci:1002:7550");
  expect(activeGpuIdentity({ gpuDevice: [{ active: true, vendorId: 0x1002 }] })).toBeUndefined();
  expect(activeGpuIdentity({ gpuDevice: [{ active: true }, { active: true }] })).toBeUndefined();
  expect(activeGpuIdentity(null)).toBeUndefined();
});

describe("Windows GPU presentation contract", () => {
  const frame = () => nativeFrame({ platform: "windows", formatNamespace: "dxgi", ioSurface: undefined,
    ntHandle: Buffer.from([8, 0, 0, 0, 0, 0, 0, 0]), adapterLuid: "00000000000123de",
    pixelFormat: "bgra", sourcePixelFormat: 103, surfacePixelFormat: 87,
    zeroCpuReadback: true, preparationPath: "gpu-conversion",
    color: { primaries: 1, transfer: 13, matrix: 0, fullRange: true } });
  it("accepts only the qualified immutable BGRA NT route with actual DXGI facts", () => {
    expect(isImportableNativeFrame(frame())).toBe(true);
    for (const overrides of [{ ntHandle: Buffer.alloc(8) }, { ntHandle: Buffer.alloc(4) },
      { surfacePixelFormat: 103 }, { adapterLuid: "adapter 0" }, { ioSurface: Buffer.alloc(8) },
      { pixels: Buffer.alloc(4) }, { zeroCpuReadback: false }, { formatNamespace: "corevideo" as const }]) {
      expect(isImportableNativeFrame({ ...frame(), ...overrides })).toBe(false);
    }
    expect(formatPixelFormatFourcc(87, "dxgi")).toBe("DXGI_B8G8R8A8_UNORM (87)");
  });
});

describe("Windows CPU presentation contract", () => {
  const frame = () => nativeFrame({
    platform: "windows", formatNamespace: "cpu", ioSurface: undefined,
    pixelFormat: "i420", sourcePixelFormat: 1, surfacePixelFormat: 1,
    width: 3, height: 3, visibleWidth: 3, visibleHeight: 3,
    pixels: Buffer.alloc(17), zeroCpuReadback: false, preparationPath: "cpu-frame",
  });

  it("admits bounded odd-sized I420 with honest preparation facts", () => {
    expect(isImportableNativeFrame(frame())).toBe(true);
    expect(isImportableNativeFrame({ ...frame(), preparationPath: "cpu-readback" })).toBe(true);
    expect(isImportableNativeFrame({ ...frame(), pixels: Buffer.alloc(16) })).toBe(false);
    expect(isImportableNativeFrame({ ...frame(), zeroCpuReadback: true })).toBe(false);
    expect(isImportableNativeFrame({ ...frame(), preparationPath: "direct" })).toBe(false);
  });

  it("rejects foreign namespaces, handles, layouts and invalid rotation", () => {
    expect(isImportableNativeFrame({ ...frame(), formatNamespace: "drm" })).toBe(false);
    expect(isImportableNativeFrame({ ...frame(), sourcePixelFormat: 0x3231_5559 })).toBe(false);
    expect(isImportableNativeFrame({ ...frame(), ioSurface: Buffer.alloc(8) })).toBe(false);
    expect(isImportableNativeFrame({ ...frame(), rotationDegrees: 45 })).toBe(false);
    expect(isImportableNativeFrame({ ...frame(), width: 4096, height: 2160 })).toBe(false);
  });
});

describe("NativeVideoPresentationService Windows GPU hint and rejectImport", () => {
  const originalPlatform = process.platform;

  afterEach(() => {
    Object.defineProperty(process, "platform", {
      configurable: true,
      value: originalPlatform,
    });
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  function makeWindowsAddon() {
    let onFrame: ((frame: NativePresentationFrame) => void) | null = null;
    const release = vi.fn();
    const rejectImport = vi.fn();
    const close = vi.fn();
    const setExpectedPid = vi.fn();

    class FakeWindowsReceiver {
      readonly pipePath = "\\\\.\\pipe\\tungstn-test";
      setExpectedPid = setExpectedPid;
      release = release;
      rejectImport = rejectImport;
      close = close;
      start(callback: (frame: NativePresentationFrame) => void) {
        onFrame = callback;
      }
    }

    return {
      addon: {
        isWindowsPresentationSupported: () => true,
        WindowsPresentationReceiver: FakeWindowsReceiver,
        isLinuxPresentationSupported: () => false,
        LinuxPresentationReceiver: FakeWindowsReceiver,
        isMacosPresentationSupported: () => false,
        MacosPresentationReceiver: FakeWindowsReceiver,
      },
      emitFrame: (frame: NativePresentationFrame) => onFrame?.(frame),
      release,
      rejectImport,
    };
  }

  it("collects active GPU identity on win32 into sidecarEnvironment and rejects failed Windows imports", async () => {
    Object.defineProperty(process, "platform", {
      configurable: true,
      value: "win32",
    });
    electronMocks.getGPUInfo.mockResolvedValueOnce({
      gpuDevice: [{ active: true, vendorId: 0x10de, deviceId: 0x2684 }],
    });
    electronMocks.importSharedTexture.mockImplementationOnce(() => {
      throw new Error("DXGI cross-adapter import failed");
    });

    const { addon, emitFrame, release, rejectImport } = makeWindowsAddon();
    const mainWindow = {
      isDestroyed: () => false,
      webContents: {
        isCrashed: () => false,
        isDestroyed: () => false,
        isLoadingMainFrame: () => false,
        mainFrame: { detached: false, isDestroyed: () => false },
      },
    } as unknown as BrowserWindow;

    const service = new NativeVideoPresentationService({
      addonPath: "fake.node",
      getMainWindow: () => mainWindow,
      isRendererReady: () => true,
      loadAddon: () => addon,
    });

    try {
      await service.start();
      expect(service.sidecarEnvironment()).toMatchObject({
        TUNGSTN_PRESENTATION_PIPE: "\\\\.\\pipe\\tungstn-test",
        TUNGSTN_PRESENTATION_GPU_DEVICE: "pci:10de:2684",
      });

      emitFrame(nativeFrame({
        platform: "windows",
        formatNamespace: "dxgi",
        ioSurface: undefined,
        ntHandle: Buffer.from([8, 0, 0, 0, 0, 0, 0, 0]),
        adapterLuid: "00000000000123de",
        pixelFormat: "bgra",
        sourcePixelFormat: 87,
        surfacePixelFormat: 87,
        zeroCpuReadback: true,
        preparationPath: "direct",
        frameToken: "1:99",
        color: { primaries: 1, transfer: 13, matrix: 0, fullRange: true },
      }));

      await vi.waitFor(() => expect(rejectImport).toHaveBeenCalledWith("1:99"));
      expect(release).not.toHaveBeenCalled();
    } finally {
      service.close();
    }
  });

  it("bounds win32 GPU info startup query to 500 ms when app.getGPUInfo hangs", async () => {
    vi.useFakeTimers();
    Object.defineProperty(process, "platform", {
      configurable: true,
      value: "win32",
    });
    electronMocks.getGPUInfo.mockReturnValueOnce(new Promise(() => undefined));

    const { addon } = makeWindowsAddon();
    const service = new NativeVideoPresentationService({
      addonPath: "fake.node",
      getMainWindow: () => null,
      isRendererReady: () => false,
      loadAddon: () => addon,
    });

    try {
      let settled = false;
      const startPromise = service.start().then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(499);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await startPromise;
      expect(settled).toBe(true);
      expect(service.sidecarEnvironment().TUNGSTN_PRESENTATION_GPU_DEVICE).toBeUndefined();
    } finally {
      service.close();
    }
  });

  it("pipelines 3 concurrent in-flight frames per track without prematurely replacing frame #2", async () => {
    Object.defineProperty(process, "platform", {
      configurable: true,
      value: "win32",
    });
    electronMocks.getGPUInfo.mockResolvedValueOnce({
      gpuDevice: [{ active: true, vendorId: 0x10de, deviceId: 0x2684 }],
    });

    const releaseCallbacks = new Map<string, () => void>();
    const sendDeferreds: Array<{ promise: Promise<void>; resolve: () => void }> = [];
    const sentFrameIds: string[] = [];

    electronMocks.importSharedTexture.mockImplementation(
      (options: { allReferencesReleased: () => void }) => {
        const idx = releaseCallbacks.size + 1;
        releaseCallbacks.set(`import-${idx}`, options.allReferencesReleased);
        return { release: vi.fn() };
      },
    );
    electronMocks.sendSharedTexture.mockImplementation(
      (_target?: unknown, metadata?: { frameId: string }) => {
        const next = deferred();
        sendDeferreds.push(next);
        if (metadata) sentFrameIds.push(metadata.frameId);
        return next.promise;
      },
    );

    const { addon, emitFrame, release, rejectImport } = makeWindowsAddon();
    const mainWindow = {
      isDestroyed: () => false,
      webContents: {
        isCrashed: () => false,
        isDestroyed: () => false,
        isLoadingMainFrame: () => false,
        mainFrame: { detached: false, isDestroyed: () => false },
      },
    } as unknown as BrowserWindow;

    const service = new NativeVideoPresentationService({
      addonPath: "fake.node",
      getMainWindow: () => mainWindow,
      isRendererReady: () => true,
      loadAddon: () => addon,
    });

    const windowsBgraFrame = (token: string) =>
      nativeFrame({
        platform: "windows",
        formatNamespace: "dxgi",
        ioSurface: undefined,
        ntHandle: Buffer.from([8, 0, 0, 0, 0, 0, 0, 0]),
        adapterLuid: "00000000000123de",
        pixelFormat: "bgra",
        sourcePixelFormat: 87,
        surfacePixelFormat: 87,
        zeroCpuReadback: true,
        preparationPath: "direct",
        trackId: "screen_share",
        frameToken: token,
        color: { primaries: 1, transfer: 13, matrix: 0, fullRange: true },
      });

    try {
      await service.start();

      emitFrame(windowsBgraFrame("1:1"));
      emitFrame(windowsBgraFrame("1:2"));
      emitFrame(windowsBgraFrame("1:3"));

      await vi.waitFor(() => expect(sentFrameIds).toEqual(["1:1", "1:2", "1:3"]));
      expect(release).not.toHaveBeenCalled();
      expect(rejectImport).not.toHaveBeenCalled();

      // Frame #4 waits in the single pending slot; frame #5 replaces frame #4 (never frame #2).
      emitFrame(windowsBgraFrame("1:4"));
      expect(sentFrameIds).toEqual(["1:1", "1:2", "1:3"]);
      expect(release).not.toHaveBeenCalled();

      emitFrame(windowsBgraFrame("1:5"));
      expect(release).toHaveBeenCalledTimes(1);
      expect(release).toHaveBeenCalledWith("1:4");
      expect(sentFrameIds).toEqual(["1:1", "1:2", "1:3"]);

      // Completing frame #2 frees one of the 3 in-flight slots so frame #5 starts delivering.
      sendDeferreds[1]?.resolve();
      await vi.waitFor(() => expect(sentFrameIds).toEqual(["1:1", "1:2", "1:3", "1:5"]));

      for (const pending of sendDeferreds) pending.resolve();
      for (const cb of releaseCallbacks.values()) cb();
      await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(5));
      expect(rejectImport).not.toHaveBeenCalled();
    } finally {
      service.close();
    }
  });
});
