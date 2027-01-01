import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as ts from "typescript";
import type { NativeVideoFrameMetadata } from "./native-video-presentation-metadata";
import type { ElectronAPI } from "./preload-api";
import { MAX_CLIPBOARD_IMAGE_BYTES } from "./remote-image-contract";

type SharedTextureReceiver = (
  payload: { importedSharedTexture: { release: () => void } },
  metadata: unknown,
) => Promise<void>;

const electronMock = vi.hoisted(() => {
  const ipcListeners = new Map<string, (...args: unknown[]) => unknown>();
  let exposedApi: ElectronAPI | null = null;
  let sharedTextureReceiver: SharedTextureReceiver | null = null;
  return {
    ipcListeners,
    get exposedApi() {
      return exposedApi;
    },
    get sharedTextureReceiver() {
      return sharedTextureReceiver;
    },
    reset() {
      ipcListeners.clear();
      exposedApi = null;
      sharedTextureReceiver = null;
    },
    contextBridge: {
      exposeInMainWorld: vi.fn((_name: string, api: ElectronAPI) => {
        exposedApi = api;
      }),
    },
    ipcRenderer: {
      invoke: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => undefined),
      on: vi.fn((channel: string, listener: (...args: unknown[]) => unknown) => {
        ipcListeners.set(channel, listener);
      }),
      removeListener: vi.fn(),
      send: vi.fn(),
      sendSync: vi.fn(() => []),
    },
    sharedTexture: {
      setSharedTextureReceiver: vi.fn((receiver: SharedTextureReceiver) => {
        sharedTextureReceiver = receiver;
      }),
    },
  };
});

vi.mock("electron", () => ({
  contextBridge: electronMock.contextBridge,
  ipcRenderer: electronMock.ipcRenderer,
  sharedTexture: electronMock.sharedTexture,
}));

function sampleMetadata(
  overrides: Partial<NativeVideoFrameMetadata> = {},
): NativeVideoFrameMetadata {
  return {
    deadlineFallback: false,
    decodeOutputEpochUs: 1_700_000_000_000_000,
    decodeOutputMonotonicUs: 10_000_000_000,
    decodeOutputWebrtcClockUs: 900_000,
    electronDeliveryMeasurementUnavailable: false,
    electronDeliveryUs: 250,
    electronImportUs: 100,
    electronQueueWaitUs: 50,
    electronSendMonotonicUs: 10_000_000_500,
    formatNamespace: "drm",
    frameId: "1:1",
    kind: "tungstn-native-video-frame",
    nativeBridgeElapsedUs: 500,
    nativeReceiveMonotonicUs: 10_000_000_400,
    preparationDurationUs: 0,
    preparationPath: "direct",
    presentationEpoch: "1",
    protocolVersion: 8,
    remainingRenderLeadUs: 30_000,
    renderDeadlineEpochUs: 1_700_000_000_030_000,
    renderLeadUs: 30_000,
    rotationDegrees: 0,
    sourcePixelFormat: 0x3231_564e,
    surfacePixelFormat: 0x3231_564e,
    trackId: "TR_screen",
    webrtcRenderDeadlineUs: 930_000,
    zeroCpuReadback: true,
    ...overrides,
  };
}

async function loadPreloadModule() {
  vi.resetModules();
  electronMock.reset();
  vi.stubGlobal("window", {
    addEventListener: vi.fn(),
    postMessage: vi.fn(),
  });
  return import("./preload");
}

describe("sandboxed preload", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each([
    "electron/preload.ts",
    "electron/screen-share-picker-preload.ts",
  ])("%s does not import local modules at runtime", (relativePath) => {
    const path = resolve(process.cwd(), relativePath);
    const source = ts.createSourceFile(
      path,
      readFileSync(path, "utf8"),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );

    const runtimeRelativeImports = source.statements.flatMap((statement) => {
      if (
        !ts.isImportDeclaration(statement)
        || !ts.isStringLiteral(statement.moduleSpecifier)
        || !statement.moduleSpecifier.text.startsWith(".")
        || statement.importClause?.isTypeOnly
      ) {
        return [];
      }
      return [statement.moduleSpecifier.text];
    });

    expect(runtimeRelativeImports).toEqual([]);
  });

  it("estimates sandboxed IPC delivery via running-min performance.now and detects renderer stalls", async () => {
    const { createElectronDeliveryEstimator } = await loadPreloadModule();
    // Main clock starts at 10,000,000,000 us; renderer performance.now() starts at 5,000 ms (5,000,000 us).
    // True constant offset is -9,995,000,000 us.
    let perfNowMs = 5_000.3; // Frame 1 arrives with 300 us true IPC latency.
    const estimate = createElectronDeliveryEstimator({
      hrtimeUs: () => null,
      performanceNowMs: () => perfNowMs,
    });

    // First valid sample anchors the lower bound.
    expect(estimate(10_000_000_000)).toBe(0);

    // Frame 2 arrives 150 us faster -> tightens running minimum cleanly.
    perfNowMs = 5_016.817;
    expect(estimate(10_000_016_667)).toBe(0);

    // Frame 3 arrives with +100 us jitter over the minimum.
    perfNowMs = 5_033.583;
    expect(estimate(10_000_033_333)).toBe(100);

    // Frame 4 suffers a +20 ms main-thread stall.
    perfNowMs = 5_070.15;
    expect(estimate(10_000_050_000)).toBe(20_000);

    // Wall-clock jumps (Date.now) do not affect the monotonic estimator.
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3_600_000);
    perfNowMs = 5_066.817;
    expect(estimate(10_000_066_667)).toBe(0);

    // Invalid timestamps do not poison minClockDeltaUs.
    expect(estimate(0)).toBeNull();
    expect(estimate(-100)).toBeNull();
    expect(estimate(Number.NaN)).toBeNull();
    expect(estimate(Number.MAX_SAFE_INTEGER + 1)).toBeNull();

    // Subsequent valid frame still measures accurately against the existing anchor.
    perfNowMs = 5_088.483;
    expect(estimate(10_000_083_333)).toBe(5_000);

    // A single future-outlier timestamp (+10 s) must NOT poison the existing anchor.
    perfNowMs = 5_100.15;
    expect(estimate(20_000_100_000)).toBeNull();
    perfNowMs = 5_118.817;
    expect(estimate(10_000_116_667)).toBe(2_000);

    // A single past-outlier timestamp (-10 s) must NOT poison the existing anchor.
    perfNowMs = 5_133.483;
    expect(estimate(100_000)).toBeNull();
    perfNowMs = 5_151.15;
    expect(estimate(10_000_150_000)).toBe(1_000);

    // Genuine downward epoch discontinuity (> 5 s) re-anchors on the second consistent sample.
    perfNowMs = 5_166.817;
    expect(estimate(20_000_000_000)).toBeNull();
    perfNowMs = 5_186.817;
    expect(estimate(20_000_016_667)).toBe(3_333);

    // Genuine upward clock discontinuity (> 5 s, e.g. suspend/resume) also re-anchors cleanly.
    perfNowMs = 15_203.484;
    expect(estimate(20_000_033_334)).toBeNull();
    perfNowMs = 15_222.151;
    expect(estimate(20_000_050_001)).toBe(2_000);
  });

  it("uses direct hrtime delta when process.hrtime.bigint is available", async () => {
    const { createElectronDeliveryEstimator } = await loadPreloadModule();
    let hrtimeUs = 10_000_000_450;
    const estimate = createElectronDeliveryEstimator({
      hrtimeUs: () => hrtimeUs,
      performanceNowMs: () => 0,
    });

    expect(estimate(10_000_000_000)).toBe(450);
    hrtimeUs = 10_000_000_000;
    expect(estimate(10_000_001_000)).toBeNull();
  });

  it("applies the sandboxed monotonic estimator on both sharedTexture and CPU frame receivers", async () => {
    const originalHrtime = process.hrtime;
    Object.defineProperty(process, "hrtime", {
      configurable: true,
      value: undefined,
    });
    let perfNowMs = 1_000.0;
    const perfSpy = vi.spyOn(performance, "now").mockImplementation(() => perfNowMs);

    class FakeVideoFrame {
      closed = false;
      clone() {
        return new FakeVideoFrame();
      }
      close() {
        this.closed = true;
      }
    }

    try {
      await loadPreloadModule();
      vi.stubGlobal("VideoFrame", FakeVideoFrame);

      const received: NativeVideoFrameMetadata[] = [];
      electronMock.exposedApi?.onNativeVideoFrame?.(async (_texture, metadata) => {
        received.push(metadata);
      });

      const release = vi.fn();
      const receiver = electronMock.sharedTextureReceiver;
      expect(receiver).not.toBeNull();

      // Anchor on first sharedTexture frame.
      await receiver!(
        { importedSharedTexture: { release } },
        sampleMetadata({
          electronSendMonotonicUs: 50_000_000_000,
          electronDeliveryUs: 200,
          remainingRenderLeadUs: 30_000,
        }),
      );

      // Deliver a stalled sharedTexture frame (+20 ms delay).
      perfNowMs = 1_036.667;
      await receiver!(
        { importedSharedTexture: { release } },
        sampleMetadata({
          electronSendMonotonicUs: 50_000_016_667,
          electronDeliveryUs: 200,
          remainingRenderLeadUs: 30_000,
        }),
      );

      // Deliver a CPU compatibility frame with a +10 ms delay using the same anchor.
      const cpuHandler = electronMock.ipcListeners.get("native-video-cpu-frame");
      expect(cpuHandler).toBeDefined();
      perfNowMs = 1_043.333;
      await cpuHandler!(
        {},
        {
          metadata: sampleMetadata({
            electronSendMonotonicUs: 50_000_033_333,
            electronDeliveryUs: 300,
            formatNamespace: "cpu",
            preparationPath: "cpu-frame",
            remainingRenderLeadUs: 25_000,
            zeroCpuReadback: false,
          }),
          pixels: new Uint8Array(6),
          width: 2,
          height: 2,
        },
      );

      expect(received).toHaveLength(3);
      expect(received[0]).toMatchObject({
        electronDeliveryMeasurementUnavailable: false,
        electronDeliveryUs: 200,
        remainingRenderLeadUs: 30_000,
        deadlineFallback: false,
      });
      expect(received[1]).toMatchObject({
        electronDeliveryMeasurementUnavailable: false,
        electronDeliveryUs: 20_200,
        remainingRenderLeadUs: 10_000,
        deadlineFallback: false,
      });
      expect(received[2]).toMatchObject({
        electronDeliveryMeasurementUnavailable: false,
        electronDeliveryUs: 10_300,
        remainingRenderLeadUs: 15_000,
        deadlineFallback: false,
      });
    } finally {
      perfSpy.mockRestore();
      Object.defineProperty(process, "hrtime", {
        configurable: true,
        value: originalHrtime,
      });
    }
  });

  it("exposes getWindowVisible and validates boolean payloads on onWindowVisibleChanged", async () => {
    await loadPreloadModule();
    const api = electronMock.exposedApi;
    expect(api).not.toBeNull();

    electronMock.ipcRenderer.invoke.mockResolvedValueOnce(true);
    await expect(api!.getWindowVisible()).resolves.toBe(true);
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith("get-window-visible");

    const received: boolean[] = [];
    const unsubscribe = api!.onWindowVisibleChanged((visible) => received.push(visible));
    const listener = electronMock.ipcListeners.get("window-visible-changed");
    expect(listener).toBeDefined();

    listener!({}, true);
    listener!({}, false);
    listener!({}, "not-a-boolean");
    listener!({}, null);
    expect(received).toEqual([true, false]);

    unsubscribe();
    expect(electronMock.ipcRenderer.removeListener).toHaveBeenCalledWith(
      "window-visible-changed",
      listener,
    );
  });

  it("passes plain Uint8Array directly and wraps Uint8Array subclasses with exact byteOffset into VideoFrame without copying", async () => {
    const capturedBuffers: Uint8Array[] = [];
    class FakeVideoFrame {
      constructor(data: Uint8Array) {
        capturedBuffers.push(data);
      }
      clone() {
        return this;
      }
      close() {}
    }

    await loadPreloadModule();
    vi.stubGlobal("VideoFrame", FakeVideoFrame);
    const fromSpy = vi.spyOn(Uint8Array, "from");

    const receivedFrames: NativeVideoFrameMetadata[] = [];
    electronMock.exposedApi?.onNativeVideoFrame?.(async (_texture, metadata) => {
      receivedFrames.push(metadata);
    });

    const cpuHandler = electronMock.ipcListeners.get("native-video-cpu-frame");
    expect(cpuHandler).toBeDefined();

    // 1. Plain Uint8Array passes straight through without copying.
    const plainPixels = new Uint8Array([10, 20, 30, 40, 128, 129]);
    await cpuHandler!(
      {},
      {
        metadata: sampleMetadata({
          formatNamespace: "cpu",
          frameId: "1:10",
          preparationPath: "cpu-frame",
          zeroCpuReadback: false,
        }),
        pixels: plainPixels,
        width: 2,
        height: 2,
      },
    );

    // 2. Uint8Array subclass with non-zero byteOffset wraps the exact underlying slice without copying.
    class SubUint8Array extends Uint8Array {}
    const backing = new ArrayBuffer(16);
    new Uint8Array(backing).set([0, 0, 0, 0, 51, 52, 53, 54, 130, 131, 0, 0, 0, 0, 0, 0]);
    const subPixels = new SubUint8Array(backing, 4, 6);
    await cpuHandler!(
      {},
      {
        metadata: sampleMetadata({
          formatNamespace: "cpu",
          frameId: "1:11",
          preparationPath: "cpu-frame",
          zeroCpuReadback: false,
        }),
        pixels: subPixels,
        width: 2,
        height: 2,
      },
    );

    // 3. Node Buffer slice (real Electron IPC subclass with non-zero byteOffset) wraps cleanly.
    const pool = Buffer.from([9, 9, 61, 62, 63, 64, 140, 141, 9, 9]);
    const bufferSlice = pool.subarray(2, 8);
    await cpuHandler!(
      {},
      {
        metadata: sampleMetadata({
          formatNamespace: "cpu",
          frameId: "1:12",
          preparationPath: "cpu-readback",
          zeroCpuReadback: false,
        }),
        pixels: bufferSlice,
        width: 2,
        height: 2,
      },
    );

    expect(fromSpy).not.toHaveBeenCalled();
    expect(receivedFrames).toHaveLength(3);
    expect(capturedBuffers).toHaveLength(3);

    expect(capturedBuffers[0]).toBe(plainPixels);
    expect(capturedBuffers[0].constructor).toBe(Uint8Array);
    expect(Array.from(capturedBuffers[0])).toEqual([10, 20, 30, 40, 128, 129]);

    expect(capturedBuffers[1]).not.toBe(subPixels);
    expect(capturedBuffers[1].constructor).toBe(Uint8Array);
    expect(capturedBuffers[1].buffer).toBe(backing);
    expect(capturedBuffers[1].byteOffset).toBe(4);
    expect(capturedBuffers[1].byteLength).toBe(6);
    expect(Array.from(capturedBuffers[1])).toEqual([51, 52, 53, 54, 130, 131]);

    expect(capturedBuffers[2]).not.toBe(bufferSlice);
    expect(capturedBuffers[2].constructor).toBe(Uint8Array);
    expect(capturedBuffers[2].buffer).toBe(bufferSlice.buffer);
    expect(capturedBuffers[2].byteOffset).toBe(bufferSlice.byteOffset);
    expect(capturedBuffers[2].byteLength).toBe(6);
    expect(Array.from(capturedBuffers[2])).toEqual([61, 62, 63, 64, 140, 141]);
  });

  it("keeps preload writeClipboardImage byte limit synchronized with MAX_CLIPBOARD_IMAGE_BYTES", async () => {
    const preloadPath = resolve(process.cwd(), "electron/preload.ts");
    const source = ts.createSourceFile(
      preloadPath,
      readFileSync(preloadPath, "utf8"),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );

    function evalNumericExpression(node: ts.Expression): number | null {
      if (ts.isParenthesizedExpression(node)) {
        return evalNumericExpression(node.expression);
      }
      if (ts.isNumericLiteral(node)) {
        return Number(node.text);
      }
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.AsteriskToken) {
        const left = evalNumericExpression(node.left);
        const right = evalNumericExpression(node.right);
        return left !== null && right !== null ? left * right : null;
      }
      return null;
    }

    let clipboardLimitValue: number | null = null;
    const visit = (node: ts.Node) => {
      if (
        ts.isMethodDeclaration(node)
        && ts.isIdentifier(node.name)
        && node.name.text === "writeClipboardImage"
        && node.body
      ) {
        const scanMethod = (child: ts.Node) => {
          if (
            ts.isBinaryExpression(child)
            && child.operatorToken.kind === ts.SyntaxKind.GreaterThanToken
            && ts.isPropertyAccessExpression(child.left)
            && child.left.name.text === "byteLength"
          ) {
            clipboardLimitValue = evalNumericExpression(child.right);
          }
          ts.forEachChild(child, scanMethod);
        };
        ts.forEachChild(node.body, scanMethod);
      }
      ts.forEachChild(node, visit);
    };
    ts.forEachChild(source, visit);

    expect(clipboardLimitValue).toBe(MAX_CLIPBOARD_IMAGE_BYTES);

    const rendererClipboardPath = resolve(
      process.cwd(),
      "src/core/platform/clipboard-image-error.ts",
    );
    const rendererSource = ts.createSourceFile(
      rendererClipboardPath,
      readFileSync(rendererClipboardPath, "utf8"),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
    let rendererLimitValue: number | null = null;
    const visitRenderer = (node: ts.Node) => {
      if (
        ts.isVariableDeclaration(node)
        && ts.isIdentifier(node.name)
        && node.name.text === "MAX_CLIPBOARD_IMAGE_BYTES"
        && node.initializer
      ) {
        rendererLimitValue = evalNumericExpression(node.initializer);
      }
      ts.forEachChild(node, visitRenderer);
    };
    ts.forEachChild(rendererSource, visitRenderer);
    expect(rendererLimitValue).toBe(MAX_CLIPBOARD_IMAGE_BYTES);

    await loadPreloadModule();
    const api = electronMock.exposedApi;
    expect(api).not.toBeNull();
    electronMock.ipcRenderer.invoke.mockClear();

    const atLimit = new Uint8Array(1);
    Object.defineProperty(atLimit, "byteLength", { value: MAX_CLIPBOARD_IMAGE_BYTES });
    electronMock.ipcRenderer.invoke.mockResolvedValueOnce({ animatedFrameOnly: true });
    await expect(api!.writeClipboardImage(atLimit)).resolves.toEqual({ animatedFrameOnly: true });
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledExactlyOnceWith(
      "clipboard-write-image",
      atLimit,
    );

    electronMock.ipcRenderer.invoke.mockClear();
    const overLimit = new Uint8Array(1);
    Object.defineProperty(overLimit, "byteLength", { value: MAX_CLIPBOARD_IMAGE_BYTES + 1 });
    await expect(api!.writeClipboardImage(overLimit)).rejects.toThrow(
      "Clipboard image must be a non-empty bounded byte buffer",
    );
    expect(electronMock.ipcRenderer.invoke).not.toHaveBeenCalled();

    const copyReq = { clientId: "alice", mediaKey: `alice~sha256:${"a".repeat(64)}` };
    electronMock.ipcRenderer.invoke.mockResolvedValueOnce({ animatedFrameOnly: false });
    await expect(api!.copyMediaDownloadImage(copyReq)).resolves.toEqual({ animatedFrameOnly: false });
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledExactlyOnceWith(
      "media-download-copy-image",
      copyReq,
    );

    electronMock.ipcRenderer.invoke.mockClear();
    const copyFileReq = { clientId: "alice", mediaKey: `alice~sha256:${"f".repeat(64)}` };
    electronMock.ipcRenderer.invoke.mockResolvedValueOnce({ ok: true });
    await expect(api!.copyMediaDownloadFile(copyFileReq)).resolves.toEqual({ ok: true });
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledExactlyOnceWith(
      "media-download-copy-file",
      copyFileReq,
    );

    electronMock.ipcRenderer.send.mockClear();
    const dragReq = { clientId: "alice", mediaKey: `alice~sha256:${"b".repeat(64)}` };
    expect(api!.startMediaDownloadDrag(dragReq)).toBeUndefined();
    expect(electronMock.ipcRenderer.send).toHaveBeenCalledExactlyOnceWith(
      "media-download-start-drag",
      dragReq,
    );
  });

  it("exposes resumable download IPC methods, optional legacyMediaKey status lookup, and forwards resumable failure metadata", async () => {
    await loadPreloadModule();
    const api = electronMock.exposedApi;
    expect(api).not.toBeNull();
    electronMock.ipcRenderer.invoke.mockClear();

    const resumableList = [
      {
        bytesReceived: 1_048_576,
        filename: "clip.mp4",
        mediaKey: `alice~sha256:${"c".repeat(64)}`,
        totalBytes: 10_485_760,
        updatedAtMs: 1_700_000_000_000,
      },
    ];
    electronMock.ipcRenderer.invoke.mockResolvedValueOnce(resumableList);
    await expect(api!.listResumableMediaDownloads({ clientId: "alice" })).resolves.toEqual(resumableList);
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      "media-download-resumable-list",
      { clientId: "alice" },
    );

    const discardReq = { clientId: "alice", mediaKey: `alice~sha256:${"c".repeat(64)}` };
    electronMock.ipcRenderer.invoke.mockResolvedValueOnce({ ok: true });
    await expect(api!.discardResumableMediaDownload(discardReq)).resolves.toEqual({ ok: true });
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      "media-download-discard",
      discardReq,
    );

    // 1-arg getMediaDownloadStatus remains backwards-compatible; 2-arg forwards legacyMediaKey.
    electronMock.ipcRenderer.invoke.mockClear();
    const newKey = `alice~sha256:${"d".repeat(64)}`;
    const legacyKey = `alice~sha256:${"e".repeat(64)}`;
    await api!.getMediaDownloadStatus(newKey);
    expect(electronMock.ipcRenderer.invoke).toHaveBeenLastCalledWith("media-download-status", newKey);

    await api!.getMediaDownloadStatus(newKey, legacyKey);
    expect(electronMock.ipcRenderer.invoke).toHaveBeenLastCalledWith(
      "media-download-status",
      newKey,
      legacyKey,
    );

    // startMediaDownload forwards discardPartial.
    const startReq = {
      clientId: "alice",
      discardPartial: true,
      filename: "clip.mp4",
      mediaKey: newKey,
      url: "mxc://example.org/clip",
    };
    await api!.startMediaDownload(startReq);
    expect(electronMock.ipcRenderer.invoke).toHaveBeenLastCalledWith("media-download-start", startReq);

    // onMediaDownloadFinished forwards resumable, bytesReceived, and totalBytes (and ignores malformed values).
    const events: unknown[] = [];
    const unsub = api!.onMediaDownloadFinished((event) => events.push(event));
    const listener = electronMock.ipcListeners.get("media-download-finished");
    expect(listener).toBeDefined();

    listener!({}, {
      bytesReceived: 524_288,
      code: "network",
      downloadId: "dl-1",
      filename: "clip.mp4",
      mediaKey: newKey,
      message: "Network error during download.",
      resumable: true,
      state: "failed",
      totalBytes: 2_097_152,
    });
    listener!({}, {
      bytesReceived: -1,
      code: "stalled",
      filename: "clip2.mp4",
      mediaKey: newKey,
      resumable: "yes",
      state: "failed",
      totalBytes: null,
    });

    expect(events).toEqual([
      {
        bytesReceived: 524_288,
        code: "network",
        downloadId: "dl-1",
        filename: "clip.mp4",
        mediaKey: newKey,
        message: "Network error during download.",
        resumable: true,
        state: "failed",
        totalBytes: 2_097_152,
      },
      {
        code: "stalled",
        filename: "clip2.mp4",
        mediaKey: newKey,
        state: "failed",
        totalBytes: null,
      },
    ]);

    unsub();
  });
});
