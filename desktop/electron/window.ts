import { devToolsKey, devToolsLetter } from "./menu-shortcuts";
import { BrowserWindow, dialog } from "electron";
import path from "path";
import {
  APP_DOCUMENT_URL,
  DEV_APP_URL,
  isTrustedAppDocument,
} from "./security";
import { registerWindowNavigationGuards } from "./window-navigation";
import { shouldMonitorRendererStartup } from "./renderer-startup-navigation";
import type { InitialWindowAppearance } from "./transparent-material-policy";

const DEFAULT_RENDERER_STARTUP_TIMEOUT_MS = 20_000;
const WINDOW_BACKGROUND_COLOR = "#050b16";

interface MainWindowServiceOptions {
  dirname: string;
  getInitialWindowAppearance?: () => InitialWindowAppearance;
  isDev: boolean;
  isQuitting: () => boolean;
  onDidStartLoading: () => void;
  onRendererReady: () => void;
  onWindowCreated?: (window: BrowserWindow) => void;
  rendererStartupTimeoutMs?: number;
}

export class MainWindowService {
  private readonly dirname: string;
  private readonly getInitialWindowAppearance?: () => InitialWindowAppearance;
  private readonly isDev: boolean;
  private readonly isQuitting: () => boolean;
  private readonly onDidStartLoading: () => void;
  private readonly onRendererReady: () => void;
  private readonly onWindowCreated?: (window: BrowserWindow) => void;
  private readonly rendererStartupTimeoutMs: number;
  private mainWindow: BrowserWindow | null = null;
  private rendererReady = false;
  private rendererStartupFailed = false;
  private screenLocked = false;
  private systemSuspended = false;
  private lastPublishedVisible: boolean | null = null;
  private startupTimeout: ReturnType<typeof setTimeout> | null = null;

  constructor(options: MainWindowServiceOptions) {
    this.dirname = options.dirname;
    this.getInitialWindowAppearance = options.getInitialWindowAppearance;
    this.isDev = options.isDev;
    this.isQuitting = options.isQuitting;
    this.onDidStartLoading = options.onDidStartLoading;
    this.onRendererReady = options.onRendererReady;
    this.onWindowCreated = options.onWindowCreated;
    this.rendererStartupTimeoutMs =
      options.rendererStartupTimeoutMs ?? DEFAULT_RENDERER_STARTUP_TIMEOUT_MS;
  }

  getMainWindow(): BrowserWindow | null {
    return this.mainWindow;
  }

  isMainWindowVisible(): boolean {
    const win = this.mainWindow;
    return !this.screenLocked
      && !this.systemSuspended
      && Boolean(win && !win.isDestroyed() && win.isVisible() && !win.isMinimized());
  }

  setScreenLocked(locked: boolean): void {
    if (this.screenLocked === locked) return;
    this.screenLocked = locked;
    this.publishCurrentWindowVisible();
  }

  setSystemSuspended(suspended: boolean): void {
    if (this.systemSuspended === suspended) return;
    this.systemSuspended = suspended;
    this.publishCurrentWindowVisible();
  }

  showMainWindow(): void {
    if (!this.mainWindow) {
      this.createWindow();
      return;
    }

    if (this.mainWindow.isMinimized()) {
      this.mainWindow.restore();
    }

    if (this.rendererReady || this.rendererStartupFailed) {
      this.showAndFocus(this.mainWindow);
    }
  }

  handleRendererReady(webContentsId: number): boolean {
    const win = this.mainWindow;
    if (!win || win.webContents.id !== webContentsId) return false;

    this.clearStartupTimeout();
    this.rendererReady = true;
    this.rendererStartupFailed = false;
    this.onRendererReady();
    this.showAndFocus(win);
    this.publishCurrentWindowVisible(win);
    return true;
  }

  handleRendererFatal(webContentsId: number, failure: unknown): boolean {
    const win = this.mainWindow;
    if (!win || win.webContents.id !== webContentsId) return false;

    this.clearStartupTimeout();
    this.rendererReady = false;
    this.rendererStartupFailed = true;
    this.onDidStartLoading();
    console.error("[renderer-startup] Renderer reported a fatal error", {
      failure: normalizeRendererFailure(failure),
      url: win.webContents.getURL(),
    });
    this.showAndFocus(win);
    return true;
  }

  createWindow(): void {
    this.clearStartupTimeout();
    this.lastPublishedVisible = null;
    this.rendererReady = false;
    this.rendererStartupFailed = false;
    const appearance = this.getInitialWindowAppearance?.() ?? {
      backgroundColor: WINDOW_BACKGROUND_COLOR,
    };
    this.mainWindow = new BrowserWindow({
      width: 1280,
      height: 800,
      minWidth: 640,
      minHeight: 600,
      ...(appearance.frame === false
        ? { frame: false }
        : { titleBarStyle: "hidden" }),
      ...(process.platform === "darwin" && {
        trafficLightPosition: { x: 12, y: 10 },
      }),
      ...(appearance.vibrancy !== undefined && {
        vibrancy: appearance.vibrancy,
      }),
      ...(appearance.visualEffectState !== undefined && {
        visualEffectState: appearance.visualEffectState,
      }),
      ...(appearance.backgroundMaterial !== undefined && {
        backgroundMaterial: appearance.backgroundMaterial,
      }),
      ...(appearance.transparent !== undefined && {
        transparent: appearance.transparent,
      }),
      ...(appearance.hasShadow !== undefined && {
        hasShadow: appearance.hasShadow,
      }),
      show: false,
      backgroundColor: appearance.backgroundColor,
      webPreferences: {
        preload: path.join(this.dirname, "preload.js"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
        webSecurity: true,
      },
    });

    registerWindowNavigationGuards(this.mainWindow, { isDev: this.isDev });
    this.registerWindowLifecycle(this.mainWindow);
    this.onWindowCreated?.(this.mainWindow);

    if (this.isDev) {
      void loadDevUrl(this.mainWindow);
    } else {
      void this.mainWindow.loadURL(APP_DOCUMENT_URL);
    }
  }

  private registerWindowLifecycle(win: BrowserWindow): void {
    const publishWindowActive = (active: boolean) => {
      if (win.isDestroyed() || win.webContents.isDestroyed()) return;
      win.webContents.send("window-active-changed", active);
    };
    const publishCurrentWindowActive = () => {
      publishWindowActive(
        win.isVisible() && !win.isMinimized() && win.isFocused(),
      );
    };

    const publishWindowVisible = () => {
      this.publishCurrentWindowVisible(win);
    };

    // Browser focus APIs can remain `true` while an Electron window is
    // minimized on Windows. Use native window lifecycle events as the source
    // of truth on every desktop platform.
    win.on("focus", publishCurrentWindowActive);
    win.on("blur", () => publishWindowActive(false));
    win.on("minimize", () => {
      publishWindowActive(false);
      publishWindowVisible();
    });
    win.on("restore", () => {
      publishCurrentWindowActive();
      publishWindowVisible();
    });
    win.on("maximize", publishWindowVisible);
    win.on("unmaximize", publishWindowVisible);
    win.on("show", () => {
      publishCurrentWindowActive();
      publishWindowVisible();
    });
    win.on("hide", () => {
      publishWindowActive(false);
      publishWindowVisible();
    });

    if (this.isDev) {
      const webRequest = win.webContents.session.webRequest;
      const webContentsId = win.webContents.id;
      // The renderer's import() error omits Chromium's underlying network error.
      // Log it in the main process so it survives renderer recovery reloads.
      webRequest.onErrorOccurred({ urls: [`${DEV_APP_URL}/*`] }, (details) => {
        if (details.webContentsId !== webContentsId || details.resourceType !== "script") {
          return;
        }
        console.warn("[renderer-startup] Dev module request failed", {
          url: details.url,
          error: details.error,
          timestamp: details.timestamp,
        });
      });
      win.once("closed", () => webRequest.onErrorOccurred(null));

      win.webContents.on("before-input-event", (_event, input) => {
        if (
          input.key === devToolsKey ||
          (input.control && input.shift && input.key === devToolsLetter)
        ) {
          this.mainWindow?.webContents.toggleDevTools();
        }
      });
    }

    win.webContents.on("did-start-navigation", (details) => {
      if (this.mainWindow !== win) return;
      if (details.isMainFrame && !details.isSameDocument) {
        this.lastPublishedVisible = null;
      }
      if (
        !isTrustedAppDocument(details.url, { isDev: this.isDev }) ||
        !shouldMonitorRendererStartup(details, this.isDev, this.rendererReady)
      ) {
        return;
      }
      this.rendererReady = false;
      this.rendererStartupFailed = false;
      this.onDidStartLoading();
      this.armStartupTimeout(win);
    });

    win.webContents.on(
      "did-fail-load",
      (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
        if (!isMainFrame || errorCode === -3) return;
        if (validatedURL && !isTrustedAppDocument(validatedURL, { isDev: this.isDev })) return;
        this.handleLowLevelStartupFailure(win, "navigation failed", {
          errorCode,
          errorDescription,
          validatedURL,
        });
      },
    );

    win.webContents.on("preload-error", (_event, preloadPath, error) => {
      this.handleLowLevelStartupFailure(win, "preload failed", {
        message: error.message,
        preloadPath,
      });
    });

    win.webContents.on("render-process-gone", (_event, details) => {
      if (this.isQuitting() && details.reason === "clean-exit") return;
      this.handleLowLevelStartupFailure(win, "renderer process exited", details);
    });

    win.on("close", (event) => {
      if (!this.isQuitting()) {
        event.preventDefault();
        this.mainWindow?.hide();
      }
    });

    win.on("closed", () => {
      this.clearStartupTimeout();
      this.lastPublishedVisible = null;
      this.rendererReady = false;
      this.rendererStartupFailed = false;
      this.onDidStartLoading();
      this.mainWindow = null;
    });
  }

  private publishCurrentWindowVisible(
    win: BrowserWindow | null = this.mainWindow,
  ): void {
    if (
      !win
      || this.mainWindow !== win
      || win.isDestroyed()
      || win.webContents.isDestroyed()
    ) {
      return;
    }
    const visible = this.isMainWindowVisible();
    if (this.lastPublishedVisible === visible) return;
    this.lastPublishedVisible = visible;
    win.webContents.send("window-visible-changed", visible);
  }

  private armStartupTimeout(win: BrowserWindow): void {
    this.clearStartupTimeout();
    this.startupTimeout = setTimeout(() => {
      this.startupTimeout = null;
      if (this.mainWindow !== win || this.rendererReady || this.rendererStartupFailed) {
        return;
      }
      this.handleLowLevelStartupFailure(win, "renderer readiness timed out", {
        timeoutMs: this.rendererStartupTimeoutMs,
        url: win.webContents.getURL(),
      });
    }, this.rendererStartupTimeoutMs);
  }

  private clearStartupTimeout(): void {
    if (this.startupTimeout === null) return;
    clearTimeout(this.startupTimeout);
    this.startupTimeout = null;
  }

  private handleLowLevelStartupFailure(
    win: BrowserWindow,
    reason: string,
    details: unknown,
  ): void {
    if (this.mainWindow !== win || this.rendererStartupFailed) return;

    this.clearStartupTimeout();
    this.rendererReady = false;
    this.rendererStartupFailed = true;
    this.onDidStartLoading();
    console.error(`[renderer-startup] ${reason}`, details);
    this.showAndFocus(win);
    void dialog.showMessageBox(win, {
      type: "error",
      title: "Tungstn couldn’t start",
      message: "Tungstn couldn’t finish loading.",
      detail: "Restart the app and try again. Diagnostic details were written to the app log.",
    });
  }

  private showAndFocus(win: BrowserWindow): void {
    if (win.isDestroyed()) return;
    win.show();
    win.focus();
  }
}

function normalizeRendererFailure(failure: unknown): Record<string, string> {
  if (typeof failure !== "object" || failure === null) {
    return { message: describeRendererFailureValue(failure) };
  }

  const value = failure as Record<string, unknown>;
  return Object.fromEntries(
    ["name", "message", "source", "stack"]
      .filter((key) => typeof value[key] === "string")
      .map((key) => [key, (value[key] as string).slice(0, 8_000)]),
  );
}

function describeRendererFailureValue(value: unknown): string {
  if (typeof value === "string") return value.slice(0, 8_000);
  return `Invalid renderer failure payload (${typeof value})`;
}

async function loadDevUrl(win: BrowserWindow): Promise<void> {
  for (let attempt = 1; attempt <= 30; attempt++) {
    try {
      await win.loadURL(DEV_APP_URL);
      return;
    } catch {
      if (attempt === 1) console.log("[electron] Waiting for Vite dev server...");
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  await win.loadURL(DEV_APP_URL);
}
