import { registerAllowedIpcListener } from "./ipc-allowlist";
import { randomBytes, randomUUID } from "crypto";
import { copyFileSync, existsSync, mkdirSync } from "fs";
import path from "path";
import { app, ipcMain, sharedTexture, type BrowserWindow } from "electron";
import {
  adjustRemainingRenderLead,
  formatPixelFormatFourcc,
  NATIVE_VIDEO_FRAME_KIND,
  PRESENTATION_PROTOCOL_VERSION,
  type NativeVideoFrameMetadata,
} from "./native-video-presentation-metadata";

import { activeGpuIdentity, isImportableNativeFrame, linuxColorSpace, type NativePresentationFrame } from "./native-video-presentation-contract";
export { activeGpuIdentity, isImportableNativeFrame, linuxColorSpace, type NativePresentationFrame } from "./native-video-presentation-contract";

import { BoundedPresentationPump, type PresentationPumpItem } from "./bounded-presentation-pump";
export { BoundedPresentationPump, type PresentationPumpItem } from "./bounded-presentation-pump";

const MACH_SERVICE_PREFIX = "chat.tungstn.presenter.";
const MAX_PRESENTATION_FRAMES_PER_TRACK = 3;
const MAX_TRACK_PUMPS = 64;
const WINDOWS_GPU_INFO_TIMEOUT_MS = 500;
const GPU_INFO_REFRESH_COOLDOWN_MS = 5_000;
const GPU_INFO_MISSING_RETRY_COOLDOWN_MS = 1_000;
const GPU_INFO_FRAME_RETRY_COOLDOWN_MS = 30_000;

interface NativePresentationReceiver {
  readonly socketPath?: string;
  readonly pipePath?: string;
  setExpectedPid?(pid: number): void;
  close(): void;
  release(frameToken: string): void;
  rejectImport?(frameToken: string): void;
  confirmImport?(frameToken: string, device?: string): void;
  start(callback: (frame: NativePresentationFrame) => void): void;
}

interface NativePresentationAddon {
  isWindowsPresentationSupported(): boolean;
  WindowsPresentationReceiver: new (nonceHex: string) => NativePresentationReceiver;
  isLinuxPresentationSupported(): boolean;
  LinuxPresentationReceiver: new (nonceHex: string) => NativePresentationReceiver;
  isMacosPresentationSupported(): boolean;
  MacosPresentationReceiver: new (
    serviceName: string,
    nonceHex: string,
  ) => NativePresentationReceiver;
}

interface NativeVideoPresentationOptions {
  addonPath: string;
  getMainWindow: () => BrowserWindow | null;
  isRendererReady: () => boolean;
  loadAddon?: (addonPath: string) => NativePresentationAddon;
}

export type { NativeVideoFrameMetadata } from "./native-video-presentation-metadata";

export class NativeVideoPresentationService {
  private readonly nonceHex = randomBytes(16).toString("hex");
  private readonly serviceName = `${MACH_SERVICE_PREFIX}${randomUUID()}`;
  private readonly addonRunId = `${process.pid}-${randomUUID()}`;
  private receiver: NativePresentationReceiver | null = null;
  private reportedFirstFrame = false;
  private importDevice: string | undefined;
  private gpuInfoRefreshInFlight: Promise<string | undefined> | null = null;
  private lastGpuInfoRefreshAtMs = 0;
  private lastGpuInfoUpdateQueryAtMs = 0;
  private lastFrameGpuInfoRetryAtMs = 0;
  private listeningForGpuInfoUpdate = false;
  private reportedFrameContractFailure = false;
  private reportedImportFailure = false;
  private reportedProtocolMismatch = false;
  private reportedSendFailure = false;
  private readonly pumps = new Map<string, BoundedPresentationPump<NativeFrameLease>>();
  private readonly cpuDeliveries = new Map<string, { resolve(): void; frame: Electron.WebFrameMain }>();
  private blockedCpuFrame: Electron.WebFrameMain | null = null;
  private readonly onCpuRelease = (event: Electron.IpcMainEvent, token: unknown) => {
    if (typeof token !== "string") return;
    const delivery = this.cpuDeliveries.get(token);
    if (delivery && event.senderFrame === delivery.frame) delivery.resolve();
  };

  private readonly onRendererReady = (event: Electron.IpcMainEvent) => {
    const window = this.options.getMainWindow();
    if (window && !window.isDestroyed() && event.senderFrame === window.webContents.mainFrame) {
      this.blockedCpuFrame = null;
    }
  };

  private readonly onGpuInfoUpdate = () => {
    if (!this.receiver || this.gpuInfoRefreshInFlight) return;
    const now = Date.now();
    if (this.importDevice !== undefined) {
      if (now - this.lastGpuInfoRefreshAtMs < GPU_INFO_REFRESH_COOLDOWN_MS) return;
    } else if (
      this.lastGpuInfoUpdateQueryAtMs > 0
      && now - this.lastGpuInfoUpdateQueryAtMs < GPU_INFO_MISSING_RETRY_COOLDOWN_MS
    ) {
      return;
    }
    this.lastGpuInfoUpdateQueryAtMs = now;
    void this.queryActiveGpuIdentityWithTimeout(WINDOWS_GPU_INFO_TIMEOUT_MS);
  };

  constructor(private readonly options: NativeVideoPresentationOptions) {}

  async start(): Promise<void> {
    if (!["darwin", "linux", "win32"].includes(process.platform) || this.receiver) return;
    if (!this.options.loadAddon && !existsSync(this.options.addonPath)) {
      console.warn(
        `[native-video] Presentation addon is unavailable at ${this.options.addonPath}`,
      );
      return;
    }

    try {
      const addon = this.options.loadAddon
        ? this.options.loadAddon(this.options.addonPath)
        : (require(this.loadableAddonPath()) as NativePresentationAddon);
      const supported = process.platform === "darwin" ? addon.isMacosPresentationSupported()
        : process.platform === "win32" ? addon.isWindowsPresentationSupported()
        : addon.isLinuxPresentationSupported();
      if (!supported) return;
      const receiver = process.platform === "darwin"
        ? new addon.MacosPresentationReceiver(this.serviceName, this.nonceHex)
        : process.platform === "win32" ? new addon.WindowsPresentationReceiver(this.nonceHex)
        : new addon.LinuxPresentationReceiver(this.nonceHex);
      if (process.platform !== "linux" && typeof receiver.setExpectedPid !== "function") {
        receiver.close();
        throw new Error("Presentation addon requires sidecar PID authentication");
      }
      receiver.start((frame) => this.present(frame));
      this.receiver = receiver;
      const register = ipcMain.on.bind(ipcMain);
      registerAllowedIpcListener(register, "native-video-cpu-release", this.onCpuRelease);
      registerAllowedIpcListener(register, "native-video-renderer-ready", this.onRendererReady);
      if ((process.platform === "win32" || process.platform === "linux") && typeof app?.on === "function") {
        app.on("gpu-info-update", this.onGpuInfoUpdate);
        this.listeningForGpuInfoUpdate = true;
      }
      if (process.platform === "linux") {
        void this.queryActiveGpuIdentityWithTimeout(WINDOWS_GPU_INFO_TIMEOUT_MS);
      } else if (process.platform === "win32") {
        this.importDevice = await this.queryActiveGpuIdentityWithTimeout(WINDOWS_GPU_INFO_TIMEOUT_MS);
      }
      console.info(`[native-video] ${process.platform} presentation bridge started`);
    } catch (error) {
      console.error("[native-video] Failed to start presentation bridge:", error);
    }
  }

  private async fetchActiveGpuIdentity(): Promise<string | undefined> {
    if (typeof app?.getGPUInfo !== "function") return undefined;
    // On Windows (especially Optimus/multi-GPU laptops), `app.getGPUInfo("basic")` leaves every
    // adapter marked `active: false` with no ANGLE renderer info. Querying `"complete"` populates
    // the real active ANGLE/D3D11 adapter (~100 ms) before sidecar spawn.
    const order: ReadonlyArray<"complete" | "basic"> = process.platform === "win32"
      ? ["complete", "basic"]
      : ["basic", "complete"];
    for (const infoType of order) {
      try {
        const info = await app.getGPUInfo(infoType);
        const identity = activeGpuIdentity(info);
        if (identity) return identity;
      } catch {
        // Fall through to the secondary query or leave unreported.
      }
    }
    return undefined;
  }

  private queryActiveGpuIdentityWithTimeout(timeoutMs: number): Promise<string | undefined> {
    if (typeof app?.getGPUInfo !== "function") return Promise.resolve(undefined);
    if (this.gpuInfoRefreshInFlight) return this.gpuInfoRefreshInFlight;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const query = this.fetchActiveGpuIdentity()
      .then((identity) => {
        if (identity && this.receiver) this.importDevice = identity;
        return identity;
      })
      .catch(() => undefined);
    const timeout = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), timeoutMs);
      timer.unref?.();
    });
    const run = Promise.race([query, timeout]).finally(() => {
      if (timer !== null) clearTimeout(timer);
      this.lastGpuInfoRefreshAtMs = Date.now();
      if (this.gpuInfoRefreshInFlight === run) {
        this.gpuInfoRefreshInFlight = null;
      }
    });
    this.gpuInfoRefreshInFlight = run;
    return run;
  }

  private maybeRefreshImportDeviceOnFrame(): void {
    if (
      (process.platform !== "win32" && process.platform !== "linux")
      || !this.receiver
      || this.importDevice !== undefined
      || this.gpuInfoRefreshInFlight
    ) {
      return;
    }
    const now = Date.now();
    if (
      this.lastFrameGpuInfoRetryAtMs > 0
      && now - this.lastFrameGpuInfoRetryAtMs < GPU_INFO_FRAME_RETRY_COOLDOWN_MS
    ) {
      return;
    }
    this.lastFrameGpuInfoRetryAtMs = now;
    void this.queryActiveGpuIdentityWithTimeout(WINDOWS_GPU_INFO_TIMEOUT_MS);
  }

  private loadableAddonPath(): string {
    if (process.platform !== "win32" || app.isPackaged) return this.options.addonPath;
    // Windows locks loaded DLLs. Load a process-private copy so the Rust watcher can
    // atomically stage the next build while this Electron process is still running.
    const directory = path.join(path.dirname(this.options.addonPath), ".tungstn-presenter-runtime", this.addonRunId);
    const destination = path.join(directory, "tungstn-media-presenter.node");
    if (!existsSync(destination)) {
      mkdirSync(directory, { recursive: true });
      copyFileSync(this.options.addonPath, destination);
    }
    return destination;
  }

  sidecarEnvironment(): NodeJS.ProcessEnv {
    if (!this.receiver) return {};
    if (process.platform === "darwin") {
      return { TUNGSTN_PRESENTATION_MACH_SERVICE: this.serviceName };
    }
    if (process.platform === "win32") {
      const env: NodeJS.ProcessEnv = {
        TUNGSTN_PRESENTATION_PIPE: this.receiver.pipePath,
        TUNGSTN_PRESENTATION_PID: String(process.pid),
      };
      if (this.importDevice) {
        env.TUNGSTN_PRESENTATION_GPU_DEVICE = this.importDevice;
      }
      return env;
    }
    return { TUNGSTN_PRESENTATION_SOCKET: this.receiver.socketPath };
  }

  setSidecarPid(pid: number): void {
    this.receiver?.setExpectedPid?.(pid);
  }

  sidecarNonce(): Buffer {
    return Buffer.from(this.nonceHex, "hex");
  }

  close(): void {
    if (this.listeningForGpuInfoUpdate) {
      this.listeningForGpuInfoUpdate = false;
      if (typeof app?.removeListener === "function") {
        app.removeListener("gpu-info-update", this.onGpuInfoUpdate);
      }
    }
    this.gpuInfoRefreshInFlight = null;
    ipcMain.removeListener("native-video-cpu-release", this.onCpuRelease);
    ipcMain.removeListener("native-video-renderer-ready", this.onRendererReady);
    for (const delivery of this.cpuDeliveries.values()) delivery.resolve();
    this.cpuDeliveries.clear();
    for (const pump of this.pumps.values()) pump.close();
    this.pumps.clear();
    this.receiver?.close();
    this.receiver = null;
  }

  private present(frame: NativePresentationFrame): void {
    const receiver = this.receiver;
    if (!receiver) return;
    let released = false;
    let importFailed = false;
    const releaseNativeSurface = () => {
      if (released) return;
      released = true;
      try {
        if (
          importFailed
          && (frame.platform === "linux" || frame.platform === "windows")
          && receiver.rejectImport
        ) {
          receiver.rejectImport(frame.frameToken);
        } else {
          receiver.release(frame.frameToken);
        }
      } catch {
        // The receiver may already be closing during application shutdown.
      }
    };
    if (frame.protocolVersion !== PRESENTATION_PROTOCOL_VERSION) {
      if (!this.reportedProtocolMismatch) {
        this.reportedProtocolMismatch = true;
        console.error(
          `[native-video] Rejected presentation protocol version ${frame.protocolVersion}; expected ${PRESENTATION_PROTOCOL_VERSION}`,
        );
      }
      releaseNativeSurface();
      return;
    }
    if (!isImportableNativeFrame(frame)) {
      importFailed = true;
      if (!this.reportedFrameContractFailure) {
        this.reportedFrameContractFailure = true;
        console.error(
          `[native-video] Rejected incompatible native frame track=${frame.trackId} import=${frame.pixelFormat} source=${formatPixelFormatFourcc(frame.sourcePixelFormat, frame.formatNamespace)} surface=${formatPixelFormatFourcc(frame.surfacePixelFormat, frame.formatNamespace)} path=${frame.preparationPath}`,
        );
      }
      releaseNativeSurface();
      return;
    }

    const lease: NativeFrameLease = {
      disposalTransferred: false,
      dispose: releaseNativeSurface,
      rejectImport: () => { importFailed = true; },
      electronReceiveMonotonicUs: monotonicTimeUs(),
      frame,
      signature: `${frame.presentationEpoch}:${frame.width}x${frame.height}:${frame.pixelFormat}:${frame.surfacePixelFormat}:${frame.preparationPath}`,
    };
    let pump = this.pumps.get(frame.trackId);
    if (!pump) {
      if (this.pumps.size >= MAX_TRACK_PUMPS) {
        for (const [track, candidate] of this.pumps) {
          if (candidate.idle) {
            candidate.close();
            this.pumps.delete(track);
          }
        }
        if (this.pumps.size >= MAX_TRACK_PUMPS) {
          lease.dispose();
          return;
        }
      }
      pump = new BoundedPresentationPump(
        (item) => this.deliver(item),
        (error) => this.reportSendFailure(error),
        MAX_PRESENTATION_FRAMES_PER_TRACK,
      );
      this.pumps.set(frame.trackId, pump);
    }
    pump.submit(lease);
  }

  private async deliver(lease: NativeFrameLease): Promise<void> {
    const { frame } = lease;

    const window = this.options.getMainWindow();
    if (
      !this.options.isRendererReady()
      || !window
      || window.isDestroyed()
      || window.webContents.isDestroyed()
      || window.webContents.isCrashed()
      || window.webContents.isLoadingMainFrame()
    ) {
      lease.dispose();
      return;
    }

    let targetFrame: Electron.WebFrameMain;
    try {
      targetFrame = window.webContents.mainFrame;
      if (targetFrame.detached || targetFrame.isDestroyed()) {
        lease.dispose();
        return;
      }
    } catch {
      lease.dispose();
      return;
    }

    if (!this.reportedFirstFrame) {
      this.reportedFirstFrame = true;
      console.info(
        `[native-video] Received first native frame track=${frame.trackId} size=${frame.width}x${frame.height} import=${frame.pixelFormat} source=${formatPixelFormatFourcc(frame.sourcePixelFormat, frame.formatNamespace)} surface=${formatPixelFormatFourcc(frame.surfacePixelFormat, frame.formatNamespace)} path=${frame.preparationPath} preparationUs=${frame.preparationDurationUs}`,
      );
    }

    const importStartedAtUs = monotonicTimeUs();
    let imported: Electron.SharedTextureImported | null = null;
    try {
      if (frame.pixelFormat !== "i420") imported = sharedTexture.importSharedTexture({
        textureInfo: {
          codedSize: { width: frame.width, height: frame.height },
          handle: frame.platform === "linux"
            ? { nativePixmap: frame.nativePixmap }
            : frame.platform === "windows" ? { ntHandle: frame.ntHandle }
            : { ioSurface: frame.ioSurface },
          pixelFormat: frame.pixelFormat,
          colorSpace: frame.platform !== "macos" ? linuxColorSpace(frame) : undefined,
          timestamp: frame.webrtcRenderDeadlineUs,
          visibleRect: {
            x: frame.visibleX,
            y: frame.visibleY,
            width: frame.visibleWidth,
            height: frame.visibleHeight,
          },
        },
        allReferencesReleased: lease.dispose,
      });
      lease.disposalTransferred = imported !== null;
    } catch (error) {
      if (!this.reportedImportFailure) {
        this.reportedImportFailure = true;
        console.error("[native-video] Failed to import shared texture:", error);
      }
      lease.rejectImport();
      lease.dispose();
      return;
    }

    if (imported && frame.platform !== "macos") {
      if (!this.importDevice) this.maybeRefreshImportDeviceOnFrame();
      // Telemetry failure cannot release a successfully imported allocation early.
      try { this.receiver?.confirmImport?.(frame.frameToken, this.importDevice); } catch { /* closing */ }
    }

    const metadataStartedAtUs = monotonicTimeUs();
    const electronImportUs = Math.max(0, metadataStartedAtUs - importStartedAtUs);
    const electronQueueWaitUs = Math.max(
      0,
      importStartedAtUs - lease.electronReceiveMonotonicUs,
    );
    const electronMainElapsedUs = Math.max(
      0,
      metadataStartedAtUs - lease.electronReceiveMonotonicUs,
    );
    const adjustedLead = adjustRemainingRenderLead(
      frame.remainingRenderLeadUs,
      electronMainElapsedUs,
    );
    const metadata: NativeVideoFrameMetadata = {
      deadlineFallback: frame.deadlineFallback || adjustedLead.fallback,
      decodeOutputMonotonicUs: frame.decodeOutputMonotonicUs,
      decodeOutputEpochUs: frame.decodeOutputEpochUs,
      decodeOutputWebrtcClockUs: frame.decodeOutputWebrtcClockUs,
      electronDeliveryMeasurementUnavailable: false,
      electronDeliveryUs: electronMainElapsedUs,
      electronImportUs,
      electronQueueWaitUs,
      electronSendMonotonicUs: monotonicTimeUs(),
      frameId: frame.frameToken,
      formatNamespace: frame.formatNamespace,
      kind: NATIVE_VIDEO_FRAME_KIND,
      nativeBridgeElapsedUs: frame.nativeBridgeElapsedUs,
      nativeReceiveMonotonicUs: frame.nativeReceiveMonotonicUs,
      preparationDurationUs: frame.preparationDurationUs,
      preparationPath: frame.preparationPath,
      presentationEpoch: frame.presentationEpoch,
      protocolVersion: PRESENTATION_PROTOCOL_VERSION,
      remainingRenderLeadUs: adjustedLead.remainingUs,
      renderLeadUs: frame.renderLeadUs,
      renderDeadlineEpochUs: frame.renderDeadlineEpochUs,
      rotationDegrees: frame.rotationDegrees,
      sourcePixelFormat: frame.sourcePixelFormat,
      surfacePixelFormat: frame.surfacePixelFormat,
      trackId: frame.trackId,
      webrtcRenderDeadlineUs: frame.webrtcRenderDeadlineUs,
      zeroCpuReadback: frame.zeroCpuReadback,
    };
    if (!imported) {
      await this.deliverCpuFrame(targetFrame, frame, metadata);
      return;
    }
    try {
      await sharedTexture.sendSharedTexture(
        {
          frame: targetFrame,
          importedSharedTexture: imported,
        },
        metadata,
      );
    } catch (error) {
      // Keep the lease until allReferencesReleased even if delivery failed after import.
      // That eventual acknowledgment also asks the decoder for compatibility output.
      lease.rejectImport();
      throw error;
    } finally {
      imported.release();
    }
  }

  private deliverCpuFrame(
    target: Electron.WebFrameMain,
    frame: NativePresentationFrame,
    metadata: NativeVideoFrameMetadata,
  ): Promise<void> {
    if (this.blockedCpuFrame === target) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const finish = () => {
        clearTimeout(timer);
        this.cpuDeliveries.delete(frame.frameToken);
        resolve();
      };
      // A stalled renderer stops further copies until its frame is replaced on reload.
      // CPU storage is immutable and copied before this point; this timeout never releases
      // or recycles a GPU surface on the sharedTexture path.
      const timer = setTimeout(() => { this.blockedCpuFrame = target; finish(); }, 5_000);
      this.cpuDeliveries.set(frame.frameToken, { resolve: finish, frame: target });
      try {
        target.send("native-video-cpu-frame", {
          metadata, pixels: frame.pixels, width: frame.width, height: frame.height,
          visibleRect: { x: frame.visibleX, y: frame.visibleY, width: frame.visibleWidth, height: frame.visibleHeight },
          color: frame.color,
        });
      } catch (error) {
        finish();
        reject(error);
      }
    });
  }

  private reportSendFailure(error: unknown): void {
    if (this.reportedSendFailure) return;
    this.reportedSendFailure = true;
    console.error("[native-video] Failed to send shared texture:", error);
  }
}

interface NativeFrameLease extends PresentationPumpItem {
  rejectImport(): void;
  electronReceiveMonotonicUs: number;
  frame: NativePresentationFrame;
}

function monotonicTimeUs(): number {
  return Number(process.hrtime.bigint() / 1_000n);
}

export function resolveNativeVideoPresentationAddonPath(options: {
  dirname: string;
  isDev: boolean;
  resourcesPath: string;
}): string {
  return options.isDev
    ? path.join(
        options.dirname,
        "../../target/debug/tungstn-media-presenter.node",
      )
    : path.join(options.resourcesPath, "tungstn-media-presenter.node");
}
