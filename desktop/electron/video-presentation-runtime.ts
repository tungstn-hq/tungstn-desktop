import type { BrowserWindow } from "electron";
import { sidecarBootstrapFrame } from "./sidecar-bootstrap";
import { EncodedVideoBridgeService } from "./encoded-video-bridge";
import {
  NativeVideoPresentationService,
  resolveNativeVideoPresentationAddonPath,
} from "./native-video-presentation";

interface VideoPresentationRuntimeOptions {
  dirname: string;
  getMainWindow: () => BrowserWindow | null;
  isDev: boolean;
  isRendererReady: () => boolean;
  isWindowVisible?: () => boolean;
  resourcesPath: string;
}

export class VideoPresentationRuntime {
  private readonly encodedBridge: EncodedVideoBridgeService;
  private readonly nativePresentation: NativeVideoPresentationService;

  constructor(options: VideoPresentationRuntimeOptions) {
    const rendererOptions = {
      getMainWindow: options.getMainWindow,
      isRendererReady: options.isRendererReady,
    };
    this.encodedBridge = new EncodedVideoBridgeService({
      ...rendererOptions,
      isWindowVisible: options.isWindowVisible,
    });
    this.nativePresentation = new NativeVideoPresentationService({
      ...rendererOptions,
      addonPath: resolveNativeVideoPresentationAddonPath({
        dirname: options.dirname,
        isDev: options.isDev,
        resourcesPath: options.resourcesPath,
      }),
    });
  }

  async start(): Promise<void> {
    await this.nativePresentation.start();
    try {
      await this.encodedBridge.start();
    } catch (error) {
      console.error("[encoded-video] Failed to start bridge:", error);
    }
  }

  sidecarEnvironment(): NodeJS.ProcessEnv {
    return {
      ...this.nativePresentation.sidecarEnvironment(),
      ...this.encodedBridge.sidecarEnvironment(),
    };
  }

  setSidecarPid(pid: number): void {
    this.nativePresentation.setSidecarPid(pid);
  }

  bootstrapFrame(storageKey: Buffer): Buffer {
    const presentation = this.nativePresentation.sidecarNonce();
    const encoded = this.encodedBridge.sidecarNonce();
    try { return sidecarBootstrapFrame(storageKey, presentation, encoded); }
    finally { storageKey.fill(0); presentation.fill(0); encoded.fill(0); }
  }

  close(): void {
    this.encodedBridge.close();
    this.nativePresentation.close();
  }
}
