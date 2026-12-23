import {
  app,
  desktopCapturer,
  ipcMain,
  screen,
  session,
  WebContentsView,
  type BrowserWindow,
  type DesktopCapturerSource,
  type IpcMainInvokeEvent,
  type Session,
  type WebContentsViewConstructorOptions,
} from "electron";
import fs from "node:fs";
import path from "node:path";
import type { CoreCommandId } from "./core-command-ids";
import { registerAllowedIpcHandler } from "./ipc-allowlist";
import { PICKER_PRODUCTION_CSP } from "./picker-csp";
import type { SystemThemeSnapshot } from "./preload-api";
import { SCREEN_SHARE_PICKER_SCHEME } from "./protocols";
import { DEV_APP_ORIGIN, disableSessionBackgroundNetworking } from "./security";
import type { InitialWindowAppearance } from "./transparent-material-policy";
import {
  allowScreenSharePickerNavigation,
  registerScreenSharePickerSessionLock,
} from "./window-navigation";
import {
  buildAudioCatalogFromRawCandidates,
  buildAudioOptionsForVideoCatalog,
  buildPickerStrings,
  buildPickerThemePayload,
  buildWindowsPickerCards,
  formatQualitySummary,
  mapWindowsScreenShareError,
  matchWindowAudioCandidate,
  normalizeDisplayFrequency,
  type PickerAudioOption,
  type PickerCapabilitiesLike,
  type PickerInitPayload,
  type PickerStatePayload,
  type PickerStatusMessage,
  type PickerVideoCard,
  type ResolvedAudioEntry,
  type ResolvedVideoEntry,
  type StartScreenShareRequest,
} from "./windows-screen-share-picker-model";
import {
  getWindowsSources,
  type WindowsPreviewDisplay,
  type WindowsSource,
} from "./windows-screen-share-sources";

export * from "./picker-csp";
export * from "./windows-screen-share-picker-model";

export const PICKER_PARTITION = "tungstn-screen-picker";
export const PICKER_HOST = "picker";
export const PICKER_ORIGIN = `${SCREEN_SHARE_PICKER_SCHEME}://${PICKER_HOST}`;
export const PICKER_DOCUMENT_PATH = "/screen-share-picker.html";
export const PICKER_DOCUMENT_URL = `${PICKER_ORIGIN}${PICKER_DOCUMENT_PATH}`;
export const PICKER_DEV_DOCUMENT_URL = `${DEV_APP_ORIGIN}${PICKER_DOCUMENT_PATH}`;
export const PICKER_ASSET_PATH_PREFIX = "/assets/";
export const PICKER_GRACE_MS = 350;
export const PICKER_POLL_INTERVAL_MS = 2_500;
export const PICKER_FOCUS_REFRESH_DEBOUNCE_MS = 150;

export const SCREEN_SELECTION_CANCELLED_MESSAGE = "Screen selection was cancelled.";
export const SCREEN_SHARING_STOPPED_MESSAGE = "Screen sharing was stopped.";
export const WINDOWS_SCREEN_SHARE_PICKER_VISIBLE_CHANNEL = "windows-screen-share-picker-visible";

const PICKER_ASSET_CONTENT_TYPES = new Map<string, string>([
  [".html", "text/html; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".mjs", "text/javascript; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".woff2", "font/woff2"],
  [".svg", "image/svg+xml"],
  [".png", "image/png"],
]);

interface IndexedPickerAsset {
  filePath: string;
  contentType: string;
  isDocument: boolean;
}

function hasSafeRawPickerUrlPath(rawUrl: string): boolean {
  if (rawUrl.includes("\\") || rawUrl.includes("\0")) return false;
  const schemeEnd = rawUrl.indexOf("://");
  if (schemeEnd === -1) return false;
  const pathStart = rawUrl.indexOf("/", schemeEnd + 3);
  if (pathStart === -1) return false;
  const rawPath = rawUrl.slice(pathStart).split(/[?#]/, 1)[0] ?? "";
  if (!rawPath.startsWith("/")) return false;
  for (const segment of rawPath.split("/")) {
    if (segment === "." || segment === "..") return false;
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return false;
    }
    if (
      decoded === "."
      || decoded === ".."
      || decoded.includes("/")
      || decoded.includes("\\")
      || decoded.includes("\0")
    ) {
      return false;
    }
  }
  return true;
}

function isTrustedPickerProtocolRequest(request: Request, isDocument: boolean): boolean {
  const rawOrigin = request.headers.get("origin");
  if (rawOrigin !== null && rawOrigin.trim() !== PICKER_ORIGIN) {
    return false;
  }

  const rawReferer = request.headers.get("referer");
  if (rawReferer !== null && rawReferer.trim().length > 0) {
    try {
      const refUrl = new URL(rawReferer.trim());
      if (
        refUrl.protocol !== `${SCREEN_SHARE_PICKER_SCHEME}:`
        || refUrl.host !== PICKER_HOST
        || refUrl.username
        || refUrl.password
      ) {
        return false;
      }
    } catch {
      return false;
    }
  }

  const rawSecFetchSite = request.headers.get("sec-fetch-site");
  if (rawSecFetchSite !== null) {
    const site = rawSecFetchSite.trim().toLowerCase();
    if (site === "same-origin") {
      return true;
    }
    if (site === "none") {
      if (!isDocument) return false;
      const mode = request.headers.get("sec-fetch-mode")?.trim().toLowerCase();
      const dest = request.headers.get("sec-fetch-dest")?.trim().toLowerCase();
      if (mode && mode !== "navigate") return false;
      if (dest && dest !== "document") return false;
      return true;
    }
    return false;
  }

  return true;
}

export function createPickerAssetHandler(distDir: string): (request: Request) => Promise<Response> {
  const assets = new Map<string, IndexedPickerAsset>();
  const entryHtmlPath = path.join(distDir, "screen-share-picker.html");
  if (fs.existsSync(entryHtmlPath)) {
    assets.set(PICKER_DOCUMENT_PATH, {
      filePath: entryHtmlPath,
      contentType: "text/html; charset=utf-8",
      isDocument: true,
    });
  }

  const assetsDir = path.join(distDir, "assets");
  const indexDirectory = (dir: string, urlPrefix: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      const urlKey = `${urlPrefix}/${encodeURIComponent(entry.name)}`;
      if (entry.isDirectory()) {
        indexDirectory(fullPath, urlKey);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        const contentType = PICKER_ASSET_CONTENT_TYPES.get(ext);
        if (contentType) {
          assets.set(urlKey, {
            filePath: fullPath,
            contentType,
            isDocument: false,
          });
        }
      }
    }
  };
  if (fs.existsSync(assetsDir)) {
    indexDirectory(assetsDir, "/assets");
  }

  return async (request: Request): Promise<Response> => {
    const baseHeaders = () => new Headers({
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Cache-Control": "no-store",
    });

    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response(null, { status: 405, headers: baseHeaders() });
    }
    let parsed: URL;
    try {
      parsed = new URL(request.url);
    } catch {
      return new Response(null, { status: 404, headers: baseHeaders() });
    }
    if (
      parsed.protocol !== `${SCREEN_SHARE_PICKER_SCHEME}:`
      || parsed.host !== PICKER_HOST
      || parsed.username
      || parsed.password
      || parsed.search
      || !hasSafeRawPickerUrlPath(request.url)
    ) {
      return new Response(null, { status: 404, headers: baseHeaders() });
    }
    const isDocumentRequest = parsed.pathname === PICKER_DOCUMENT_PATH;
    if (!isTrustedPickerProtocolRequest(request, isDocumentRequest)) {
      return new Response(null, { status: 403, headers: baseHeaders() });
    }
    const asset = assets.get(parsed.pathname);
    if (!asset) {
      return new Response(null, { status: 404, headers: baseHeaders() });
    }
    try {
      const body = request.method === "HEAD" ? null : await fs.promises.readFile(asset.filePath);
      const headers = baseHeaders();
      headers.set("Content-Type", asset.contentType);
      if (asset.isDocument) {
        headers.set("Content-Security-Policy", PICKER_PRODUCTION_CSP);
      }
      return new Response(body ? new Uint8Array(body) : null, { status: 200, headers });
    } catch {
      return new Response(null, { status: 404, headers: baseHeaders() });
    }
  };
}

export interface WindowsScreenSharePickerServiceOptions {
  dirname: string;
  isDev: boolean;
  distDir?: string;
  getMainWindow: () => BrowserWindow | null;
  isTrustedIpcSender: (event: IpcMainInvokeEvent) => boolean;
  getInitialWindowAppearance: () => InitialWindowAppearance;
  getThemeSnapshot: () => SystemThemeSnapshot;
  getCapabilities: () => Promise<PickerCapabilitiesLike>;
  listNativeAudioCandidates: (sessionId: string) => Promise<unknown>;
  getWindowsSources?: (workerPath: string) => Promise<WindowsSource[]>;
  getDesktopPreviews?: () => Promise<DesktopCapturerSource[]>;
  getDisplays?: () => WindowsPreviewDisplay[];
  createPickerSession?: () => Session;
  createPickerView?: (options: WebContentsViewConstructorOptions) => WebContentsView;
  workerPath?: string;
  now?: () => number;
  pollIntervalMs?: number;
  focusDebounceMs?: number;
  graceMs?: number;
}

interface ActivePickerSession {
  sessionId: string;
  request: StartScreenShareRequest;
  originEvent: IpcMainInvokeEvent;
  originDocumentVersion: number;
  getDocumentVersion: () => number;
  sidecarInvoke: (command: CoreCommandId, args: unknown) => Promise<unknown>;
  mainWindow: BrowserWindow;
  view: WebContentsView;
  attached: boolean;
  showViewOnce: () => void;
  detachMainWindowListeners: () => void;
  releaseNavigationLock: () => void;
  mode: "start" | "switch";
  phase: "loading" | "ready" | "starting";
  qualitySummary: string;
  activeSourceKey: string | null;
  stoppedPreviousDuringSwitch: boolean;
  hasBlurred: boolean;
  shownAt: number;
  lastPickerInputAt: number;
  videoCatalog: Map<string, ResolvedVideoEntry>;
  videoCards: PickerVideoCard[];
  audioCatalog: Map<string, ResolvedAudioEntry>;
  audioOptions: PickerAudioOption[];
  lastKnownAudioNames: Map<string, string>;
  audioSupported: boolean;
  audioUnavailableReason: string | null;
  hasLoadedVideo: boolean;
  hasLoadedPreviews: boolean;
  hasLoadedAudio: boolean;
  capabilitiesUnavailableReason: string | null;
  capabilitiesPromise: Promise<void> | null;
  status: PickerStatusMessage | null;
  suggestedAudioKey: string | null;
  suggestedAudioNonce: number;
  videoRefreshPromise: Promise<void> | null;
  audioRefreshPromise: Promise<void> | null;
  pollTimer: ReturnType<typeof setInterval> | null;
  focusDebounceTimer: ReturnType<typeof setTimeout> | null;
  settled: boolean;
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  promise: Promise<unknown>;
}

function isMainWindowForeground(win: BrowserWindow): boolean {
  return !win.isDestroyed() && win.isVisible() && win.isFocused() && !win.isMinimized();
}

export class WindowsScreenSharePickerService {
  private pickerSession: Session | null = null;
  private protocolRegistered = false;
  private ipcRegistered = false;
  private cachedValidCapabilities = false;
  private activeSession: ActivePickerSession | null = null;
  private readonly activeShareBySession = new Map<string, string>();
  private readonly now: () => number;
  private readonly pollIntervalMs: number;
  private readonly focusDebounceMs: number;
  private readonly graceMs: number;

  constructor(private readonly options: WindowsScreenSharePickerServiceOptions) {
    this.now = options.now ?? (() => Date.now());
    this.pollIntervalMs = options.pollIntervalMs ?? PICKER_POLL_INTERVAL_MS;
    this.focusDebounceMs = options.focusDebounceMs ?? PICKER_FOCUS_REFRESH_DEBOUNCE_MS;
    this.graceMs = options.graceMs ?? PICKER_GRACE_MS;
  }

  isOpen(): boolean {
    return this.activeSession !== null && !this.activeSession.settled;
  }

  noteShareStopped(sessionId: string): void {
    this.activeShareBySession.delete(sessionId);
    const active = this.activeSession;
    if (
      active
      && !active.settled
      && active.sessionId === sessionId
      && active.mode === "switch"
      && active.phase !== "starting"
    ) {
      active.mode = "start";
      active.activeSourceKey = null;
      active.videoCards = active.videoCards.map((card) =>
        card.isLive ? { ...card, isLive: false } : card,
      );
      this.pushState(active);
    }
  }

  noteSessionEnded(sessionId: string): void {
    this.activeShareBySession.delete(sessionId);
    const active = this.activeSession;
    if (active && !active.settled && active.sessionId === sessionId) {
      this.cancelActive();
    }
  }

  clearActiveShares(): void {
    this.activeShareBySession.clear();
  }

  cancelActive(): void {
    const active = this.activeSession;
    if (!active || active.settled) return;
    const message = active.stoppedPreviousDuringSwitch
      ? SCREEN_SHARING_STOPPED_MESSAGE
      : SCREEN_SELECTION_CANCELLED_MESSAGE;
    this.settleAndClose(active, {
      ok: false,
      error: new Error(message),
    });
  }

  registerIpc(): void {
    if (this.ipcRegistered) return;
    this.ipcRegistered = true;

    const handle = (
      channel: string,
      listener: Parameters<typeof ipcMain.handle>[1],
    ) => {
      registerAllowedIpcHandler((allowedChannel, allowedListener) => {
        ipcMain.handle(allowedChannel, allowedListener);
      }, channel, listener);
    };

    handle("screen-share-picker-ready", async (event) => {
      const active = this.assertTrustedPickerSender(event);
      active.showViewOnce();
      return {
        state: this.buildStatePayload(active),
        strings: buildPickerStrings(),
      } satisfies PickerInitPayload;
    });

    handle("screen-share-picker-refresh", async (event) => {
      const active = this.assertTrustedPickerSender(event);
      if (active.phase === "starting") return;
      await Promise.allSettled([
        this.refreshVideo(active),
        this.refreshAudio(active),
      ]);
      this.pushState(active);
    });

    handle("screen-share-picker-refresh-audio", async (event) => {
      const active = this.assertTrustedPickerSender(event);
      if (active.phase === "starting") return;
      await this.refreshAudio(active);
      this.pushState(active);
    });

    handle("screen-share-picker-confirm", async (event, rawPayload: unknown) => {
      await this.handleConfirm(event, rawPayload);
    });

    handle("screen-share-picker-cancel", async (event) => {
      const active = this.assertTrustedPickerSender(event);
      const message = active.stoppedPreviousDuringSwitch
        ? SCREEN_SHARING_STOPPED_MESSAGE
        : SCREEN_SELECTION_CANCELLED_MESSAGE;
      this.settleAndClose(active, { ok: false, error: new Error(message) });
    });

    handle("screen-share-picker-stop", async (event) => {
      await this.handleStopSharing(event);
    });
  }

  invokeStart(
    originEvent: IpcMainInvokeEvent,
    rawArgs: unknown,
    sidecarInvoke: (command: CoreCommandId, args: unknown) => Promise<unknown>,
    getDocumentVersion: () => number,
  ): Promise<unknown> {
    const mainWindow = this.options.getMainWindow();
    if (!mainWindow || mainWindow.isDestroyed()) {
      return Promise.reject(new Error("Open screen sharing in the focused window"));
    }

    const request = this.validateStartArgs(rawArgs);

    if (this.activeSession && !this.activeSession.settled) {
      if (!this.activeSession.view.webContents.isDestroyed()) {
        this.activeSession.view.webContents.focus();
      }
      return Promise.reject(new Error(SCREEN_SELECTION_CANCELLED_MESSAGE));
    }

    // Lock the isolated picker session BEFORE constructing WebContentsView so
    // app.on("web-contents-created") observes the stricter picker lock.
    const pickerSession = this.ensurePickerSession();
    const pickerDocumentUrl = this.pickerDocumentUrl();

    const viewOptions: WebContentsViewConstructorOptions = {
      webPreferences: {
        session: pickerSession,
        preload: path.join(this.options.dirname, "screen-share-picker-preload.js"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
        webSecurity: true,
        devTools: this.options.isDev,
      },
    };

    const pickerView = this.options.createPickerView
      ? this.options.createPickerView(viewOptions)
      : new WebContentsView(viewOptions);

    const releaseNavigationLock = allowScreenSharePickerNavigation(
      pickerView.webContents,
      pickerDocumentUrl,
    );

    pickerView.setBackgroundColor("#00000000");

    let resolvePromise!: (value: unknown) => void;
    let rejectPromise!: (reason: Error) => void;
    const promise = new Promise<unknown>((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });

    const activeSourceKey = this.activeShareBySession.get(request.sessionId) ?? null;
    const active: ActivePickerSession = {
      sessionId: request.sessionId,
      request,
      originEvent,
      originDocumentVersion: getDocumentVersion(),
      getDocumentVersion,
      sidecarInvoke,
      mainWindow,
      view: pickerView,
      attached: false,
      showViewOnce: () => {},
      detachMainWindowListeners: () => {},
      releaseNavigationLock,
      mode: activeSourceKey ? "switch" : "start",
      phase: "loading",
      qualitySummary: formatQualitySummary(request.config),
      activeSourceKey,
      stoppedPreviousDuringSwitch: false,
      hasBlurred: false,
      shownAt: 0,
      lastPickerInputAt: 0,
      videoCatalog: new Map(),
      videoCards: [],
      audioCatalog: new Map(),
      audioOptions: [],
      lastKnownAudioNames: new Map(),
      audioSupported: true,
      audioUnavailableReason: null,
      hasLoadedVideo: false,
      hasLoadedPreviews: false,
      hasLoadedAudio: false,
      capabilitiesUnavailableReason: null,
      capabilitiesPromise: null,
      status: null,
      suggestedAudioKey: null,
      suggestedAudioNonce: 0,
      videoRefreshPromise: null,
      audioRefreshPromise: null,
      pollTimer: null,
      focusDebounceTimer: null,
      settled: false,
      resolve: resolvePromise,
      reject: rejectPromise,
      promise,
    };

    this.activeSession = active;
    this.attachPickerViewEvents(active);
    void this.runInitialDiscovery(active);
    void pickerView.webContents.loadURL(pickerDocumentUrl).catch(() => {
      if (!active.settled) {
        this.settleAndClose(active, {
          ok: false,
          error: new Error("Could not load the screen-share picker."),
        });
      }
    });

    return promise;
  }

  private pickerDocumentUrl(): string {
    return this.options.isDev ? PICKER_DEV_DOCUMENT_URL : PICKER_DOCUMENT_URL;
  }

  private validateStartArgs(rawArgs: unknown): StartScreenShareRequest {
    if (typeof rawArgs !== "object" || rawArgs === null || Array.isArray(rawArgs)) {
      throw new Error("Invalid screen-share request");
    }
    const request = rawArgs as Record<string, unknown>;
    if (typeof request.sessionId !== "string" || request.sessionId.length === 0) {
      throw new Error("Invalid screen-share session");
    }
    const config = request.config;
    if (typeof config !== "object" || config === null || Array.isArray(config)) {
      throw new Error("Invalid screen-share configuration");
    }
    const cfg = config as Record<string, unknown>;
    if (cfg.source != null || cfg.audio_source_id != null) {
      throw new Error("Renderer may not specify native Windows capture sources directly");
    }
    return {
      ...request,
      sessionId: request.sessionId,
      config: { ...cfg },
    };
  }

  private ensurePickerSession(): Session {
    if (!this.pickerSession) {
      this.pickerSession = this.options.createPickerSession
        ? this.options.createPickerSession()
        : session.fromPartition(PICKER_PARTITION, { cache: false });
    }
    if (!this.protocolRegistered) {
      this.protocolRegistered = true;
      disableSessionBackgroundNetworking(this.pickerSession);
      registerScreenSharePickerSessionLock(this.pickerSession, {
        isDev: this.options.isDev,
        allowedDocumentUrl: this.pickerDocumentUrl(),
        allowedAssetOrigin: this.options.isDev ? DEV_APP_ORIGIN : PICKER_ORIGIN,
        allowedAssetPathPrefix: PICKER_ASSET_PATH_PREFIX,
      });
      this.pickerSession.setPermissionRequestHandler?.((_webContents, _permission, callback) => {
        callback(false);
      });
      this.pickerSession.setPermissionCheckHandler?.(() => false);
      this.pickerSession.setDisplayMediaRequestHandler?.((_request, callback) => {
        callback({});
      });
      if (!this.options.isDev) {
        const distDir = this.options.distDir ?? path.resolve(this.options.dirname, "../dist");
        this.pickerSession.protocol.handle(
          SCREEN_SHARE_PICKER_SCHEME,
          createPickerAssetHandler(distDir),
        );
      }
    }
    return this.pickerSession;
  }

  private assertTrustedPickerSender(event: IpcMainInvokeEvent): ActivePickerSession {
    const active = this.activeSession;
    const contents = active?.view.webContents;
    if (
      !active
      || active.settled
      || !contents
      || contents.isDestroyed()
      || event.sender !== contents
      || event.senderFrame !== contents.mainFrame
    ) {
      throw new Error("Blocked picker IPC call from untrusted sender");
    }
    return active;
  }

  private attachPickerViewEvents(active: ActivePickerSession): void {
    const { mainWindow, view } = active;
    const contents = view.webContents;

    const syncBounds = () => {
      if (active.settled || mainWindow.isDestroyed()) return;
      const bounds = mainWindow.getContentBounds();
      view.setBounds({
        x: 0,
        y: 0,
        width: Math.max(0, Math.round(bounds.width)),
        height: Math.max(0, Math.round(bounds.height)),
      });
    };

    const showViewOnce = () => {
      if (
        active.settled
        || active.attached
        || mainWindow.isDestroyed()
        || contents.isDestroyed()
      ) {
        return;
      }
      active.attached = true;
      syncBounds();
      mainWindow.contentView.addChildView(view);
      this.notifyPickerVisible(mainWindow, true);
      if (mainWindow.isFocused()) {
        contents.focus();
      }
      active.shownAt = this.now();
      this.startPolling(active);
      this.pushState(active);
    };
    active.showViewOnce = showViewOnce;

    const recordTrustedInput = () => {
      if (active.settled || contents.isDestroyed()) return;
      const now = this.now();
      if (
        isMainWindowForeground(mainWindow)
        && active.shownAt > 0
        && now - active.shownAt >= this.graceMs
      ) {
        active.lastPickerInputAt = now;
      }
    };

    const onMainBlur = () => {
      if (active.settled) return;
      active.hasBlurred = true;
      this.stopPolling(active);
      this.clearFocusDebounce(active);
    };

    const onMainFocus = () => {
      if (active.settled) return;
      if (active.attached && !contents.isDestroyed()) {
        contents.focus();
      }
      if (active.phase === "starting") return;
      this.startPolling(active);
      if (!active.hasBlurred) return;
      active.hasBlurred = false;
      this.clearFocusDebounce(active);
      active.focusDebounceTimer = setTimeout(() => {
        active.focusDebounceTimer = null;
        if (active.settled || active.phase !== "ready") return;
        void Promise.allSettled([
          this.refreshVideo(active),
          this.refreshAudio(active),
        ]).then(() => {
          if (!active.settled) this.pushState(active);
        });
      }, this.focusDebounceMs);
    };

    const onMainCancel = () => {
      if (active.settled) return;
      const message = active.stoppedPreviousDuringSwitch
        ? SCREEN_SHARING_STOPPED_MESSAGE
        : SCREEN_SELECTION_CANCELLED_MESSAGE;
      this.settleAndClose(active, { ok: false, error: new Error(message) });
    };

    mainWindow.on("resize", syncBounds);
    mainWindow.on("maximize", syncBounds);
    mainWindow.on("unmaximize", syncBounds);
    mainWindow.on("enter-full-screen", syncBounds);
    mainWindow.on("leave-full-screen", syncBounds);
    mainWindow.on("blur", onMainBlur);
    mainWindow.on("focus", onMainFocus);
    mainWindow.on("hide", onMainCancel);
    mainWindow.on("minimize", onMainCancel);
    mainWindow.on("closed", onMainCancel);

    let listenersDetached = false;
    active.detachMainWindowListeners = () => {
      if (listenersDetached) return;
      listenersDetached = true;
      mainWindow.removeListener("resize", syncBounds);
      mainWindow.removeListener("maximize", syncBounds);
      mainWindow.removeListener("unmaximize", syncBounds);
      mainWindow.removeListener("enter-full-screen", syncBounds);
      mainWindow.removeListener("leave-full-screen", syncBounds);
      mainWindow.removeListener("blur", onMainBlur);
      mainWindow.removeListener("focus", onMainFocus);
      mainWindow.removeListener("hide", onMainCancel);
      mainWindow.removeListener("minimize", onMainCancel);
      mainWindow.removeListener("closed", onMainCancel);
    };

    contents.once("did-finish-load", showViewOnce);

    contents.on("before-mouse-event", (_event, mouse) => {
      if (mouse.type === "mouseDown") {
        recordTrustedInput();
      }
    });

    contents.on("before-input-event", (_event, input) => {
      if (input.type === "keyDown" && !input.isAutoRepeat) {
        recordTrustedInput();
      }
    });

    contents.on("did-fail-load", (_event, errorCode, _errorDescription, _validatedURL, isMainFrame) => {
      if (!isMainFrame || errorCode === -3 || active.settled) return;
      this.settleAndClose(active, {
        ok: false,
        error: new Error("Could not load the screen-share picker."),
      });
    });

    contents.on("render-process-gone", onMainCancel);

    contents.once("destroyed", () => {
      if (!active.settled) {
        onMainCancel();
      }
    });
  }

  private async runInitialDiscovery(active: ActivePickerSession): Promise<void> {
    const capabilitiesTask = this.loadCapabilities(active).then(() => {
      if (!active.settled) this.pushState(active);
    });
    active.capabilitiesPromise = capabilitiesTask;

    const videoTask = this.refreshVideo(active, { progressive: true }).then(() => {
      if (active.settled) return;
      if (active.phase === "loading") {
        active.phase = "ready";
      }
      this.pushState(active);
    });

    const audioTask = this.refreshAudio(active).then(() => {
      if (!active.settled) this.pushState(active);
    });

    await Promise.allSettled([capabilitiesTask, videoTask, audioTask]);
    if (active.settled) return;
    if (active.phase === "loading") {
      active.phase = "ready";
    }
    this.startPolling(active);
    this.pushState(active);
  }

  private async loadCapabilities(active: ActivePickerSession): Promise<void> {
    if (this.cachedValidCapabilities) {
      return;
    }
    try {
      const capabilities = await this.options.getCapabilities();
      if (active.settled) return;
      const hasPublishableCodec =
        capabilities.publishable_hardware_codecs.length
        + capabilities.publishable_software_codecs.length
        > 0;
      if (!capabilities.capture_available || !hasPublishableCodec) {
        active.capabilitiesUnavailableReason =
          capabilities.unavailable_reason
          ?? "Native screen capture or hardware encoding is unavailable on this device.";
        active.status = {
          variant: "error",
          message: active.capabilitiesUnavailableReason,
        };
      } else {
        this.cachedValidCapabilities = true;
      }
    } catch {
      if (active.settled) return;
      active.capabilitiesUnavailableReason =
        "Native screen capture or hardware encoding is unavailable on this device.";
      active.status = {
        variant: "error",
        message: active.capabilitiesUnavailableReason,
      };
    } finally {
      active.capabilitiesPromise = null;
    }
  }

  private resolveWorkerPath(): string {
    if (this.options.workerPath) return this.options.workerPath;
    return app.isPackaged
      ? path.join(process.resourcesPath, "tungstn-video-worker.exe")
      : path.join(this.options.dirname, "../../target/debug/tungstn-video-worker.exe");
  }

  private readDisplays(): WindowsPreviewDisplay[] {
    if (this.options.getDisplays) return this.options.getDisplays();
    const primaryId = screen.getPrimaryDisplay().id;
    return screen.getAllDisplays().map((display) => ({
      id: String(display.id),
      label: typeof display.label === "string" ? display.label : "",
      isPrimary: display.id === primaryId,
      bounds: screen.dipToScreenRect(null, display.bounds),
      scaleFactor: display.scaleFactor,
      frequency: normalizeDisplayFrequency(display.displayFrequency),
    }));
  }

  private readDesktopPreviews(): Promise<DesktopCapturerSource[]> {
    if (this.options.getDesktopPreviews) return this.options.getDesktopPreviews();
    return desktopCapturer
      .getSources({
        types: ["screen", "window"],
        thumbnailSize: { width: 480, height: 270 },
        fetchWindowIcons: true,
      })
      .catch(() => []);
  }

  /** Updates ONLY videoCatalog + videoCards; NEVER clears or invalidates audioCatalog. */
  private refreshVideo(
    active: ActivePickerSession,
    options: { progressive?: boolean } = {},
  ): Promise<void> {
    if (active.settled) return Promise.resolve();
    if (active.videoRefreshPromise) return active.videoRefreshPromise;

    const loadSources = this.options.getWindowsSources ?? getWindowsSources;
    const workerPath = this.resolveWorkerPath();
    const shouldStreamWaves = Boolean(options.progressive && !active.hasLoadedVideo);
    const promise = (async () => {
      try {
        const sourcesPromise = loadSources(workerPath);
        const previewsPromise = this.readDesktopPreviews();

        let sources: WindowsSource[];
        let previews: DesktopCapturerSource[];
        if (shouldStreamWaves) {
          sources = await sourcesPromise;
          if (active.settled) return;
          const displays = this.readDisplays();
          const audioEntries = [...active.audioCatalog.values()];
          const wave1 = buildWindowsPickerCards({
            sources,
            previews: [],
            displays,
            audioEntries,
            activeSourceKey: active.activeSourceKey,
          });
          active.videoCatalog = wave1.videoCatalog;
          active.videoCards = wave1.videoCards;
          active.audioOptions = wave1.audioOptions;
          active.hasLoadedVideo = true;
          if (active.phase === "loading") {
            active.phase = "ready";
          }
          this.pushState(active);

          previews = await previewsPromise;
          if (active.settled) return;
        } else {
          [sources, previews] = await Promise.all([
            sourcesPromise,
            previewsPromise,
          ]);
          if (active.settled) return;
        }

        const displays = this.readDisplays();
        const audioEntries = [...active.audioCatalog.values()];
        const built = buildWindowsPickerCards({
          sources,
          previews,
          displays,
          audioEntries,
          activeSourceKey: active.activeSourceKey,
        });
        active.videoCatalog = built.videoCatalog;
        active.videoCards = built.videoCards;
        active.audioOptions = built.audioOptions;
        active.hasLoadedVideo = true;
        active.hasLoadedPreviews = true;
      } catch (error) {
        if (active.settled) return;
        if (!active.hasLoadedVideo) {
          active.status = {
            variant: "error",
            message: error instanceof Error
              ? error.message
              : "Windows source discovery failed. Refresh sources to try again.",
          };
        }
      }
    })().finally(() => {
      if (active.videoRefreshPromise === promise) {
        active.videoRefreshPromise = null;
      }
    });

    active.videoRefreshPromise = promise;
    return promise;
  }

  /** Updates ONLY audioCatalog + audioOptions; NEVER clears or invalidates videoCatalog. */
  private refreshAudio(active: ActivePickerSession): Promise<void> {
    if (active.settled) return Promise.resolve();
    if (active.audioRefreshPromise) return active.audioRefreshPromise;

    const promise = (async () => {
      try {
        const raw = await this.options.listNativeAudioCandidates(active.sessionId);
        if (active.settled) return;
        const parsed = buildAudioCatalogFromRawCandidates(raw);
        active.audioCatalog = parsed.audioCatalog;
        active.audioSupported = parsed.audioSupported;
        active.audioUnavailableReason = parsed.audioUnavailableReason;
        active.hasLoadedAudio = true;

        for (const entry of parsed.audioCatalog.values()) {
          active.lastKnownAudioNames.set(entry.key, entry.cleanName);
        }

        const audioEntries = [...parsed.audioCatalog.values()];
        active.audioOptions = buildAudioOptionsForVideoCatalog(active.videoCatalog, audioEntries);
        for (const option of active.audioOptions) {
          active.lastKnownAudioNames.set(option.key, option.label);
        }
        active.videoCards = active.videoCards.map((card) => {
          if (card.kind !== "window") return card;
          const videoEntry = active.videoCatalog.get(card.key);
          if (!videoEntry) return card;
          const match = matchWindowAudioCandidate(videoEntry.entry, audioEntries);
          return {
            ...card,
            hasMatchedAudio: match.matchedAudioKey !== null,
            matchedAudioKey: match.matchedAudioKey,
            hasMultipleMatchedAudio: match.hasMultipleMatchedAudio,
          };
        });
      } catch {
        if (active.settled) return;
        // Keep existing audioCatalog intact on transient failure so valid audio isn't dropped.
      }
    })().finally(() => {
      if (active.audioRefreshPromise === promise) {
        active.audioRefreshPromise = null;
      }
    });

    active.audioRefreshPromise = promise;
    return promise;
  }

  private async handleConfirm(event: IpcMainInvokeEvent, rawPayload: unknown): Promise<void> {
    const active = this.assertTrustedPickerSender(event);
    if (
      typeof rawPayload !== "object"
      || rawPayload === null
      || typeof (rawPayload as { videoKey?: unknown }).videoKey !== "string"
      || typeof (rawPayload as { audioKey?: unknown }).audioKey !== "string"
    ) {
      throw new Error("Invalid screen-share selection");
    }
    const { videoKey, audioKey } = rawPayload as { videoKey: string; audioKey: string };

    const now = this.now();
    const mainWindow = this.options.getMainWindow();
    if (
      !mainWindow
      || mainWindow !== active.mainWindow
      || !isMainWindowForeground(mainWindow)
      || active.shownAt <= 0
      || now - active.shownAt < this.graceMs
      || active.lastPickerInputAt < active.shownAt + this.graceMs
      || !this.options.isTrustedIpcSender(active.originEvent)
      || active.getDocumentVersion() !== active.originDocumentVersion
    ) {
      throw new Error("Confirm screen sharing from the focused picker window");
    }

    if (active.phase === "starting") return;
    if (active.capabilitiesUnavailableReason) {
      active.status = { variant: "error", message: active.capabilitiesUnavailableReason };
      this.pushState(active);
      return;
    }

    active.phase = "starting";
    active.status = null;
    this.stopPolling(active);
    this.clearFocusDebounce(active);
    this.pushState(active);

    if (active.capabilitiesPromise) {
      await active.capabilitiesPromise;
    }
    if (active.settled) return;
    if (active.capabilitiesUnavailableReason) {
      active.phase = "ready";
      active.status = { variant: "error", message: active.capabilitiesUnavailableReason };
      this.startPolling(active);
      this.pushState(active);
      return;
    }

    // Await any in-flight audio discovery before resolving audioKey -> workerCandidateId.
    if (active.audioRefreshPromise) {
      await active.audioRefreshPromise;
    }
    if (active.settled) return;

    const videoEntry = active.videoCatalog.get(videoKey);
    if (!videoEntry) {
      active.phase = "ready";
      active.status = {
        variant: "warning",
        message: "The selected window closed or was minimized. Choose another source.",
      };
      await Promise.allSettled([this.refreshVideo(active), this.refreshAudio(active)]);
      if (active.settled) return;
      this.startPolling(active);
      this.pushState(active);
      return;
    }

    let resolvedAudioEntry: ResolvedAudioEntry | null = null;
    if (audioKey !== "none") {
      let candidate = active.audioCatalog.get(audioKey);
      if (!candidate && !active.hasLoadedAudio) {
        await this.refreshAudio(active);
        if (active.settled) return;
        candidate = active.audioCatalog.get(audioKey);
      }
      if (!candidate || !candidate.available) {
        const appName = active.lastKnownAudioNames.get(audioKey)
          ?? candidate?.cleanName
          ?? "The selected audio source";
        active.phase = "ready";
        active.suggestedAudioKey = "none";
        active.suggestedAudioNonce += 1;
        active.status = {
          variant: "warning",
          message: `${appName} closed before audio could start. Audio switched to Video only \u2014 click Share again or choose another audio source.`,
        };
        await this.refreshAudio(active);
        if (active.settled) return;
        this.startPolling(active);
        this.pushState(active);
        return;
      }
      resolvedAudioEntry = candidate;
    }

    try {
      if (active.mode === "switch" && !active.stoppedPreviousDuringSwitch) {
        await active.sidecarInvoke("stop_room_voice_screen_share", {
          sessionId: active.sessionId,
        });
        active.stoppedPreviousDuringSwitch = true;
        this.activeShareBySession.delete(active.sessionId);
      }
      if (active.settled) return;

      const resolvedArgs = {
        ...active.request,
        config: {
          ...active.request.config,
          source: videoEntry.source,
          audio_source_id: resolvedAudioEntry ? resolvedAudioEntry.workerCandidateId : null,
        },
      };
      const result = await active.sidecarInvoke("start_room_voice_screen_share", resolvedArgs);
      if (active.settled) {
        void active.sidecarInvoke("stop_room_voice_screen_share", {
          sessionId: active.sessionId,
        }).catch(() => {});
        return;
      }
      this.activeShareBySession.set(active.sessionId, videoKey);
      this.settleAndClose(active, { ok: true, value: result });
    } catch (error) {
      if (active.settled) return;
      if (active.stoppedPreviousDuringSwitch) {
        active.mode = "start";
        active.activeSourceKey = null;
      }
      const mapped = mapWindowsScreenShareError(error);
      await Promise.allSettled([this.refreshVideo(active), this.refreshAudio(active)]);
      if (active.settled) return;
      active.phase = "ready";
      active.status = mapped;
      this.startPolling(active);
      this.pushState(active);
    }
  }

  private async handleStopSharing(event: IpcMainInvokeEvent): Promise<void> {
    const active = this.assertTrustedPickerSender(event);
    if (active.phase === "starting") return;
    if (active.mode !== "switch") {
      this.settleAndClose(active, {
        ok: false,
        error: new Error(SCREEN_SELECTION_CANCELLED_MESSAGE),
      });
      return;
    }

    active.phase = "starting";
    active.status = null;
    this.stopPolling(active);
    this.clearFocusDebounce(active);
    this.pushState(active);

    try {
      await active.sidecarInvoke("stop_room_voice_screen_share", {
        sessionId: active.sessionId,
      });
      this.activeShareBySession.delete(active.sessionId);
      active.stoppedPreviousDuringSwitch = true;
      this.settleAndClose(active, {
        ok: false,
        error: new Error(SCREEN_SHARING_STOPPED_MESSAGE),
      });
    } catch (error) {
      if (active.settled) return;
      active.phase = "ready";
      active.status = mapWindowsScreenShareError(error);
      this.startPolling(active);
      this.pushState(active);
    }
  }

  private startPolling(active: ActivePickerSession): void {
    if (
      active.settled
      || !active.attached
      || active.phase !== "ready"
      || active.pollTimer !== null
      || active.view.webContents.isDestroyed()
      || !isMainWindowForeground(active.mainWindow)
    ) {
      return;
    }
    active.pollTimer = setInterval(() => {
      if (
        active.settled
        || active.phase !== "ready"
        || active.view.webContents.isDestroyed()
        || !isMainWindowForeground(active.mainWindow)
      ) {
        return;
      }
      void this.refreshVideo(active).then(() => {
        if (!active.settled) this.pushState(active);
      });
    }, this.pollIntervalMs);
  }

  private stopPolling(active: ActivePickerSession): void {
    if (active.pollTimer !== null) {
      clearInterval(active.pollTimer);
      active.pollTimer = null;
    }
  }

  private clearFocusDebounce(active: ActivePickerSession): void {
    if (active.focusDebounceTimer !== null) {
      clearTimeout(active.focusDebounceTimer);
      active.focusDebounceTimer = null;
    }
  }

  private cleanupSessionResources(active: ActivePickerSession): void {
    this.stopPolling(active);
    this.clearFocusDebounce(active);
    active.detachMainWindowListeners();
    active.releaseNavigationLock();

    const { mainWindow, view } = active;
    if (active.attached && !mainWindow.isDestroyed()) {
      active.attached = false;
      this.notifyPickerVisible(mainWindow, false);
      try {
        mainWindow.contentView.removeChildView(view);
      } catch {
        // Ignore if view was already removed.
      }
    }

    const restoreMainFocus = () => {
      if (
        this.isOpen()
        || !isMainWindowForeground(mainWindow)
        || mainWindow.webContents.isDestroyed()
      ) {
        return;
      }
      if (typeof mainWindow.focusOnWebView === "function") {
        mainWindow.focusOnWebView();
      }
      mainWindow.webContents.focus();
      if (typeof mainWindow.webContents.send === "function") {
        mainWindow.webContents.send("window-active-changed", true);
      }
    };

    if (!view.webContents.isDestroyed()) {
      let restoredOnDestroyed = false;
      view.webContents.once("destroyed", () => {
        restoredOnDestroyed = true;
        restoreMainFocus();
      });
      view.webContents.close();
      if (!restoredOnDestroyed) {
        restoreMainFocus();
      }
    } else {
      restoreMainFocus();
    }
  }

  private notifyPickerVisible(mainWindow: BrowserWindow, visible: boolean): void {
    if (mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) return;
    if (typeof mainWindow.webContents.send === "function") {
      mainWindow.webContents.send(WINDOWS_SCREEN_SHARE_PICKER_VISIBLE_CHANNEL, visible);
    }
  }

  private settleAndClose(
    active: ActivePickerSession,
    outcome: { ok: true; value: unknown } | { ok: false; error: Error },
  ): void {
    if (active.settled) return;
    active.settled = true;
    if (this.activeSession === active) {
      this.activeSession = null;
    }
    this.cleanupSessionResources(active);
    if (outcome.ok) {
      active.resolve(outcome.value);
    } else {
      active.reject(outcome.error);
    }
  }

  private buildStatePayload(active: ActivePickerSession): PickerStatePayload {
    const appearance = this.options.getInitialWindowAppearance();
    const theme = buildPickerThemePayload(this.options.getThemeSnapshot(), appearance);
    const graceRemainingMs = active.shownAt > 0
      ? Math.max(0, this.graceMs - (this.now() - active.shownAt))
      : this.graceMs;

    return {
      mode: active.mode,
      phase: active.phase,
      qualitySummary: active.qualitySummary,
      activeSourceKey: active.activeSourceKey,
      videoCards: active.videoCards,
      audioOptions: active.audioOptions,
      audioSupported: active.audioSupported,
      audioUnavailableReason: active.audioUnavailableReason,
      hasLoadedVideo: active.hasLoadedVideo,
      hasLoadedPreviews: active.hasLoadedPreviews,
      hasLoadedAudio: active.hasLoadedAudio,
      capabilitiesUnavailableReason: active.capabilitiesUnavailableReason,
      status: active.status,
      suggestedAudioKey: active.suggestedAudioKey,
      suggestedAudioNonce: active.suggestedAudioNonce,
      graceRemainingMs,
      theme,
    };
  }

  private pushState(active: ActivePickerSession): void {
    if (active.settled || active.view.webContents.isDestroyed()) {
      return;
    }
    active.view.webContents.send("screen-share-picker-state", this.buildStatePayload(active));
  }
}
