import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  BrowserWindow,
  DesktopCapturerSource,
  IpcMainInvokeEvent,
  Rectangle,
  Session,
  WebContentsView,
  WebContentsViewConstructorOptions,
  WebFrameMain,
} from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PICKER_ASSET_PATH_PREFIX,
  PICKER_DEV_DOCUMENT_URL,
  PICKER_DOCUMENT_URL,
  PICKER_ORIGIN,
  PICKER_PRODUCTION_CSP,
  SCREEN_SELECTION_CANCELLED_MESSAGE,
  SCREEN_SHARING_STOPPED_MESSAGE,
  WINDOWS_SCREEN_SHARE_PICKER_VISIBLE_CHANNEL,
  WindowsScreenSharePickerService,
  buildAudioCatalogFromRawCandidates,
  buildWindowsPickerCards,
  createPickerAssetHandler,
  formatQualitySummary,
  mapWindowsScreenShareError,
  matchWindowAudioCandidate,
  parseWindowsAudioLabel,
  type PickerInitPayload,
  type PickerStatePayload,
} from "./windows-screen-share-picker";
import { registerScreenSharePickerSessionLock } from "./window-navigation";
import type { WindowsPreviewDisplay, WindowsSource } from "./windows-screen-share-sources";
import type { SystemThemeSnapshot } from "./preload-api";

const electronMocks = vi.hoisted(() => ({
  handle: vi.fn(),
}));

vi.mock("electron", () => ({
  app: { isPackaged: false },
  ipcMain: { handle: electronMocks.handle },
  screen: {
    getPrimaryDisplay: () => ({ id: 1 }),
    getAllDisplays: () => [],
    dipToScreenRect: (_win: unknown, rect: unknown) => rect,
  },
  desktopCapturer: { getSources: vi.fn(async () => []) },
  session: { fromPartition: vi.fn() },
  WebContentsView: vi.fn(),
}));

vi.mock("./native-i18n", () => ({
  nativeI18n: {
    t: (_key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? _key,
  },
}));

function makeThemeSnapshot(overrides: Partial<SystemThemeSnapshot> = {}): SystemThemeSnapshot {
  return {
    platform: "win32",
    shouldUseDarkColors: true,
    inForcedColorsMode: false,
    shouldUseHighContrastColors: false,
    prefersReducedTransparency: false,
    accentColor: "#5b7cfa",
    surfaces: null,
    supportsSystemColors: true,
    externalTheme: null,
    transparentMaterial: {
      supported: true,
      experimental: false,
      backend: "windows-acrylic",
      requiresRestart: false,
      windowTransparent: false,
    },
    ...overrides,
  };
}

function makePreview(
  id: string,
  displayId = "",
  thumb = "data:image/png;base64,AAAA",
  icon = "data:image/png;base64,ICON",
): DesktopCapturerSource {
  return {
    id,
    name: id,
    display_id: displayId,
    thumbnail: { isEmpty: () => !thumb, toDataURL: () => thumb },
    appIcon: { isEmpty: () => !icon, toDataURL: () => icon },
  } as unknown as DesktopCapturerSource;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("WindowsScreenSharePicker pure helpers", () => {
  it("parses and cleans WASAPI audio labels without exposing raw PIDs", () => {
    expect(parseWindowsAudioLabel("chrome.exe (PID 4820)")).toEqual({
      exeStem: "chrome.exe",
      pid: 4820,
      cleanName: "Chrome",
    });
    expect(parseWindowsAudioLabel("Spotify (PID 912)")).toEqual({
      exeStem: "Spotify",
      pid: 912,
      cleanName: "Spotify",
    });
    expect(parseWindowsAudioLabel("System audio (excluding call audio)")).toEqual({
      exeStem: "System audio (excluding call audio)",
      pid: null,
      cleanName: "System audio (excluding call audio)",
    });
  });

  it("matches audio candidates across Tier 1 (owner_pid) and Tier 2 (descendant_pids)", () => {
    const { audioCatalog } = buildAudioCatalogFromRawCandidates([
      { id: "wasapi-1-system", kind: "system_output", label: "System audio", available: true, detail: null, suggested: false, suggestion_reason: null, unavailable_reason: null },
      { id: "wasapi-1-1", kind: "application", label: "chrome (PID 5002)", available: true, detail: null, suggested: false, suggestion_reason: null, unavailable_reason: null },
      { id: "wasapi-1-2", kind: "application", label: "Spotify (PID 7000)", available: true, detail: null, suggested: false, suggestion_reason: null, unavailable_reason: null },
      { id: "wasapi-1-3", kind: "application", label: "chrome (PID 5003)", available: true, detail: null, suggested: false, suggestion_reason: null, unavailable_reason: null },
    ]);
    const audioEntries = [...audioCatalog.values()];

    const spotifyWindow: WindowsSource = {
      name: "Spotify Premium",
      source: { kind: "windows_window", window: "101", owner_pid: 7000, process_started: "10" },
    };
    expect(matchWindowAudioCandidate(spotifyWindow, audioEntries)).toEqual({
      matchedAudioKey: "pid:7000:spotify",
      hasMultipleMatchedAudio: false,
    });

    const chromeWindow: WindowsSource = {
      name: "YouTube - Google Chrome",
      source: { kind: "windows_window", window: "102", owner_pid: 5000, process_started: "11" },
      descendant_pids: [5001, 5002, 5003],
    };
    expect(matchWindowAudioCandidate(chromeWindow, audioEntries)).toEqual({
      matchedAudioKey: "pid:5002:chrome",
      hasMultipleMatchedAudio: true,
    });
  });

  it("builds sorted displays, preserves main windows, attaches Live badge, and strips PIDs from audio options", () => {
    const displays: WindowsPreviewDisplay[] = [
      { id: "d2", label: "LG UltraGear", isPrimary: false, bounds: { x: 2560, y: 0, width: 1920, height: 1080 }, scaleFactor: 1, frequency: 144 },
      { id: "d1", label: "\\\\.\\DISPLAY1", isPrimary: true, bounds: { x: 0, y: 0, width: 2560, height: 1440 }, scaleFactor: 1, frequency: 165 },
    ];
    const sources: WindowsSource[] = [
      { name: "\\\\.\\DISPLAY2", display_bounds: { x: 2560, y: 0, width: 1920, height: 1080 }, source: { kind: "windows_display", monitor: "2", device_name_hash: "20" } },
      { name: "\\\\.\\DISPLAY1", display_bounds: { x: 0, y: 0, width: 2560, height: 1440 }, source: { kind: "windows_display", monitor: "1", device_name_hash: "10" } },
      { name: "Tungstn", source: { kind: "windows_window", window: "99999", owner_pid: 1, process_started: "1" } },
      { name: "Browser Tab", source: { kind: "windows_window", window: "200", owner_pid: 5000, process_started: "11" }, descendant_pids: [5002] },
    ];
    const { audioCatalog } = buildAudioCatalogFromRawCandidates([
      { id: "wasapi-1-1", kind: "application", label: "chrome (PID 5002)", available: true, detail: null, suggested: false, suggestion_reason: null, unavailable_reason: null },
      { id: "wasapi-1-2", kind: "application", label: "discord (PID 8001)", available: true, detail: null, suggested: false, suggestion_reason: null, unavailable_reason: null },
      { id: "wasapi-1-3", kind: "application", label: "discord (PID 8002)", available: true, detail: null, suggested: false, suggestion_reason: null, unavailable_reason: null },
    ]);
    const built = buildWindowsPickerCards({
      sources,
      previews: [
        makePreview("screen:1:0", "d1"),
        makePreview("screen:2:0", "d2"),
        makePreview("window:200:0", ""),
      ],
      displays,
      audioEntries: [...audioCatalog.values()],
      activeSourceKey: "window:200:5000:11",
    });

    expect(built.videoCards.map((c) => c.key)).toEqual([
      "display:1:10",
      "display:2:20",
      "window:99999:1:1",
      "window:200:5000:11",
    ]);
    expect(built.videoCards[0]).toMatchObject({
      title: "Display 1",
      subtitle: null,
      isPrimary: true,
      resolutionLabel: "1440p",
      frequency: 165,
    });
    expect(built.videoCards[1]).toMatchObject({
      title: "Display 2",
      subtitle: "LG UltraGear",
      isPrimary: false,
      resolutionLabel: "1080p",
      frequency: 144,
    });
    expect(built.videoCards[3]).toMatchObject({
      title: "Browser Tab",
      hasMatchedAudio: true,
      matchedAudioKey: "pid:5002:chrome",
      isLive: true,
    });
    expect(built.audioOptions.map((o) => o.label)).toEqual([
      "Chrome",
      "Discord Stream 1",
      "Discord Stream 2",
    ]);
    for (const opt of built.audioOptions) {
      expect(opt.label).not.toMatch(/PID/i);
    }
  });

  it("formats quality summary and actionable error messages", () => {
    expect(formatQualitySummary({ max_width: 1920, max_height: 1080, max_fps: 60 })).toBe("1080p \u00B7 60 fps");
    expect(formatQualitySummary({ max_width: 3840, max_height: 2160, max_fps: 30 })).toBe("4K \u00B7 30 fps");
    expect(formatQualitySummary({ max_width: 16384, max_height: 16384, max_fps: 60 })).toBe("Source \u00B7 60 fps");

    const captureFailed = mapWindowsScreenShareError(
      new Error("Native screen capture failed. Select the source again; voice remains connected."),
    );
    expect(captureFailed.variant).toBe("error");
    expect(captureFailed.message).toMatch(/select the source again/i);
    expect(captureFailed.message).not.toMatch(/HDR/i);

    const genericHdrMention = mapWindowsScreenShareError(
      new Error("Unexpected failure while capturing HDR display"),
    );
    expect(genericHdrMention).toEqual({
      variant: "error",
      message: "Could not start screen sharing. Select a source and try again.",
    });
    expect(genericHdrMention.message).not.toMatch(/HDR/i);

    expect(mapWindowsScreenShareError(new Error("Screen capture permission was denied"))).toMatchObject({
      variant: "error",
      action: "view-screens",
    });
    expect(mapWindowsScreenShareError(new Error("SourceUnavailable: window closed")).variant).toBe("warning");
    expect(mapWindowsScreenShareError(new Error("SourceExpired: audio source expired")).variant).toBe("warning");
    expect(mapWindowsScreenShareError(new Error("EncoderUnavailable: busy")).message).toMatch(/Hardware video encoding/i);
    expect(
      mapWindowsScreenShareError(
        new Error("Hardware encoding is unavailable or busy for this codec and configuration."),
      ).message,
    ).toMatch(/Hardware video encoding/i);
    expect(mapWindowsScreenShareError(new Error("DeviceLost: graphics device was lost")).message).toMatch(/interrupted or timed out/i);
  });
});

describe("WindowsScreenSharePickerService WebContentsView lifecycle & security", () => {
  const tempDirs: string[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function createFixtureDist(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tungstn-picker-dist-"));
    tempDirs.push(dir);
    fs.mkdirSync(path.join(dir, "assets", "fonts"), { recursive: true });
    fs.writeFileSync(path.join(dir, "screen-share-picker.html"), "<!doctype html><html></html>");
    fs.writeFileSync(path.join(dir, "index.html"), "<!doctype html><title>main</title>");
    fs.writeFileSync(path.join(dir, "assets", "picker-abc.js"), "console.log('ok');");
    fs.writeFileSync(path.join(dir, "assets", "picker-abc.css"), "body{}");
    fs.writeFileSync(path.join(dir, "assets", "fonts", "inter.woff2"), Buffer.from([1, 2, 3]));
    fs.writeFileSync(path.join(dir, "assets", "secret.txt"), "not allowed");
    return dir;
  }

  function createHarness(options: { isDev?: boolean; distDir?: string } = {}) {
    const isDev = options.isDev ?? false;
    const distDir = options.distDir ?? (isDev ? undefined : createFixtureDist());
    let clock = 10_000;
    let documentVersion = 1;
    let mainTrusted = true;
    let mainVisible = true;
    let mainFocused = true;
    let mainMinimized = false;
    let mainDestroyed = false;
    let contentBounds: Rectangle = { x: 100, y: 80, width: 1280, height: 800 };

    const ipcHandlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown>>();
    electronMocks.handle.mockImplementation((channel: string, listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown>) => {
      ipcHandlers.set(channel, listener);
    });

    const protocolHandlers = new Map<string, (req: Request) => Promise<Response>>();
    const onBeforeRequest = vi.fn();
    const setPermissionRequestHandler = vi.fn();
    const setPermissionCheckHandler = vi.fn();
    const setDisplayMediaRequestHandler = vi.fn();
    const setSpellCheckerEnabled = vi.fn();
    const setSpellCheckerLanguages = vi.fn();
    const pickerSession = {
      webRequest: { onBeforeRequest },
      setPermissionRequestHandler,
      setPermissionCheckHandler,
      setDisplayMediaRequestHandler,
      setSpellCheckerEnabled,
      setSpellCheckerLanguages,
      protocol: {
        handle: vi.fn((scheme: string, handler: (req: Request) => Promise<Response>) => {
          protocolHandlers.set(scheme, handler);
        }),
      },
    } as unknown as Session;

    const mainFrame = { url: "tungstn-app://renderer/index.html" } as WebFrameMain;
    const mainWebContentsFocus = vi.fn();
    const mainWebContentsSend = vi.fn();
    const mainFocusOnWebView = vi.fn();
    const addChildView = vi.fn();
    const removeChildView = vi.fn();
    const mainWindow = Object.assign(new EventEmitter(), {
      isDestroyed: () => mainDestroyed,
      isVisible: () => mainVisible && !mainDestroyed,
      isFocused: () => mainFocused && !mainDestroyed,
      isMinimized: () => mainMinimized,
      getContentBounds: () => ({ ...contentBounds }),
      focusOnWebView: mainFocusOnWebView,
      contentView: { addChildView, removeChildView },
      webContents: {
        id: 1,
        mainFrame,
        isDestroyed: () => mainDestroyed,
        focus: mainWebContentsFocus,
        send: mainWebContentsSend,
      },
    }) as unknown as BrowserWindow & EventEmitter;
    const originEvent = { sender: mainWindow.webContents, senderFrame: mainFrame } as IpcMainInvokeEvent;

    const expectedDocUrl = isDev ? PICKER_DEV_DOCUMENT_URL : PICKER_DOCUMENT_URL;
    const createdViews: Array<{
      view: WebContentsView;
      contents: EventEmitter & {
        id: number;
        mainFrame: WebFrameMain;
        send: ReturnType<typeof vi.fn>;
        focus: ReturnType<typeof vi.fn>;
        loadURL: ReturnType<typeof vi.fn>;
        close: ReturnType<typeof vi.fn>;
        isDestroyed: () => boolean;
      };
      setBackgroundColor: ReturnType<typeof vi.fn>;
      setBounds: ReturnType<typeof vi.fn>;
      destroyed: () => boolean;
      states: PickerStatePayload[];
      options: WebContentsViewConstructorOptions;
    }> = [];

    let nextLoadUrlError: Error | null = null;
    const createPickerView = vi.fn((viewOptions: WebContentsViewConstructorOptions) => {
      let destroyed = false;
      const states: PickerStatePayload[] = [];
      const pickerMainFrame = { url: expectedDocUrl } as WebFrameMain;
      const loadError = nextLoadUrlError;
      nextLoadUrlError = null;
      const contents = Object.assign(new EventEmitter(), {
        id: 50 + createdViews.length,
        mainFrame: pickerMainFrame,
        isDestroyed: () => destroyed,
        focus: vi.fn(),
        loadURL: vi.fn(async () => {
          if (loadError) throw loadError;
        }),
        send: vi.fn((_channel: string, payload: PickerStatePayload) => {
          states.push(payload);
        }),
        close: vi.fn(() => {
          if (destroyed) return;
          destroyed = true;
          contents.emit("destroyed");
        }),
      });
      const setBackgroundColor = vi.fn();
      const setBounds = vi.fn();
      const view = {
        webContents: contents,
        setBackgroundColor,
        setBounds,
      } as unknown as WebContentsView;
      createdViews.push({
        view,
        contents,
        setBackgroundColor,
        setBounds,
        destroyed: () => destroyed,
        states,
        options: viewOptions,
      });
      return view;
    });

    const defaultSources: WindowsSource[] = [
      {
        name: "\\\\.\\DISPLAY1",
        display_bounds: { x: 0, y: 0, width: 1920, height: 1080 },
        source: { kind: "windows_display", monitor: "1", device_name_hash: "10" },
      },
      {
        name: "YouTube - Chrome",
        source: { kind: "windows_window", window: "200", owner_pid: 5000, process_started: "11" },
        descendant_pids: [5002],
      },
    ];

    const getWindowsSources = vi.fn(async (): Promise<WindowsSource[]> => defaultSources);
    const getDesktopPreviews = vi.fn(async (): Promise<DesktopCapturerSource[]> => [
      makePreview("screen:1:0", "d1"),
      makePreview("window:200:0"),
    ]);
    const getDisplays = vi.fn((): WindowsPreviewDisplay[] => [
      { id: "d1", label: "Dell U2723QE", isPrimary: true, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1, frequency: 60 },
    ]);
    let audioGeneration = 0;
    const listNativeAudioCandidates = vi.fn(async (): Promise<unknown> => {
      audioGeneration += 1;
      return [
        { id: `wasapi-${audioGeneration}-system`, kind: "system_output", label: "System audio (excluding call audio)", available: true, detail: null, suggested: false, suggestion_reason: null, unavailable_reason: null },
        { id: `wasapi-${audioGeneration}-1`, kind: "application", label: "chrome (PID 5002)", available: true, detail: null, suggested: false, suggestion_reason: null, unavailable_reason: null },
      ];
    });
    const getCapabilities = vi.fn(async () => ({
      capture_available: true,
      publishable_hardware_codecs: ["h264"],
      publishable_software_codecs: [],
      unavailable_reason: null,
    }));
    const sidecarInvoke = vi.fn(async (_command: string, _args: unknown): Promise<unknown> => undefined);

    const service = new WindowsScreenSharePickerService({
      dirname: path.resolve(process.cwd(), "electron"),
      isDev,
      distDir,
      getMainWindow: () => mainWindow,
      isTrustedIpcSender: () => mainTrusted,
      getInitialWindowAppearance: () => ({ backgroundColor: "#09090b", backgroundMaterial: "acrylic" }),
      getThemeSnapshot: () => makeThemeSnapshot(),
      getCapabilities,
      listNativeAudioCandidates,
      getWindowsSources,
      getDesktopPreviews,
      getDisplays,
      createPickerSession: () => pickerSession,
      createPickerView,
      now: () => clock,
      pollIntervalMs: 2_500,
      focusDebounceMs: 150,
      graceMs: 350,
    });
    service.registerIpc();

    const startPicker = (sessionId = "room-1") =>
      service.invokeStart(
        originEvent,
        {
          sessionId,
          config: {
            max_width: 1920,
            max_height: 1080,
            max_fps: 60,
            target_bitrate_bps: 6_000_000,
            codec: null,
            source: null,
            audio_source_id: null,
          },
        },
        sidecarInvoke,
        () => documentVersion,
      );

    const latestView = () => createdViews[createdViews.length - 1]!;
    const pickerEvent = () => {
      const v = latestView();
      return { sender: v.contents, senderFrame: v.contents.mainFrame } as unknown as IpcMainInvokeEvent;
    };
    const invokePicker = (channel: string, ...args: unknown[]) =>
      ipcHandlers.get(channel)!(pickerEvent(), ...args);

    const showAndInteract = () => {
      const v = latestView();
      v.contents.emit("did-finish-load");
      clock += 400;
      v.contents.emit("before-mouse-event", {}, { type: "mouseDown" });
    };

    const waitForReady = async () => {
      await vi.waitFor(() => {
        const v = latestView();
        expect(v.states.some((s) => s.phase === "ready")).toBe(true);
      });
    };

    return {
      service,
      ipcHandlers,
      protocolHandlers,
      onBeforeRequest,
      setPermissionRequestHandler,
      setPermissionCheckHandler,
      setDisplayMediaRequestHandler,
      setSpellCheckerEnabled,
      setSpellCheckerLanguages,
      mainWindow,
      addChildView,
      removeChildView,
      mainFocusOnWebView,
      mainWebContentsFocus,
      mainWebContentsSend,
      originEvent,
      createdViews,
      latestView,
      invokePicker,
      startPicker,
      showAndInteract,
      waitForReady,
      getCapabilities,
      getWindowsSources,
      getDesktopPreviews,
      listNativeAudioCandidates,
      sidecarInvoke,
      setMainVisible: (v: boolean) => { mainVisible = v; },
      setMainFocused: (v: boolean) => { mainFocused = v; },
      setMainMinimized: (v: boolean) => { mainMinimized = v; },
      setMainDestroyed: (v: boolean) => { mainDestroyed = v; },
      setContentBounds: (rect: Rectangle) => { contentBounds = rect; },
      advanceClock: (ms: number) => { clock += ms; },
      bumpDocumentVersion: () => { documentVersion += 1; },
      setMainTrusted: (v: boolean) => { mainTrusted = v; },
      failNextLoadUrl: (err: Error) => { nextLoadUrlError = err; },
    };
  }

  it("mounts transparent WebContentsView inside mainWindow.contentView, tracks resize/maximize, and restores focus on close", async () => {
    const h = createHarness({ isDev: false });
    const pending = h.startPicker();
    await h.waitForReady();

    const v = h.latestView();
    expect(v.setBackgroundColor).toHaveBeenCalledExactlyOnceWith("#00000000");
    expect(v.contents.loadURL).toHaveBeenCalledExactlyOnceWith(PICKER_DOCUMENT_URL);
    expect(v.options.webPreferences).toMatchObject({
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      webSecurity: true,
      devTools: false,
    });
    expect(h.setSpellCheckerEnabled).toHaveBeenCalledExactlyOnceWith(false);
    if (process.platform === "darwin") {
      expect(h.setSpellCheckerLanguages).not.toHaveBeenCalled();
    } else {
      expect(h.setSpellCheckerLanguages).toHaveBeenCalledExactlyOnceWith([]);
    }
    // Not attached until did-finish-load or ready to avoid a blank flash.
    expect(h.addChildView).not.toHaveBeenCalled();

    // did-finish-load attaches the view, syncs bounds, and focuses view.webContents.
    v.contents.emit("did-finish-load");
    expect(h.addChildView).toHaveBeenCalledExactlyOnceWith(v.view);
    expect(v.setBounds).toHaveBeenCalledWith({ x: 0, y: 0, width: 1280, height: 800 });
    expect(v.contents.focus).toHaveBeenCalledTimes(1);

    // Calling screen-share-picker-ready afterward does not attach a second time.
    await h.invokePicker("screen-share-picker-ready");
    expect(h.addChildView).toHaveBeenCalledTimes(1);

    // mainWindow resize and maximize sync child view bounds dynamically.
    h.setContentBounds({ x: 0, y: 0, width: 900, height: 640 });
    h.mainWindow.emit("resize");
    expect(v.setBounds).toHaveBeenLastCalledWith({ x: 0, y: 0, width: 900, height: 640 });

    h.setContentBounds({ x: 0, y: 0, width: 1920, height: 1040 });
    h.mainWindow.emit("maximize");
    expect(v.setBounds).toHaveBeenLastCalledWith({ x: 0, y: 0, width: 1920, height: 1040 });

    // Cancel removes child view, closes webContents, detaches mainWindow listeners, and restores focus.
    await h.invokePicker("screen-share-picker-cancel");
    await expect(pending).rejects.toThrow(SCREEN_SELECTION_CANCELLED_MESSAGE);
    expect(h.removeChildView).toHaveBeenCalledExactlyOnceWith(v.view);
    expect(v.contents.close).toHaveBeenCalledOnce();
    expect(v.destroyed()).toBe(true);
    expect(h.mainWebContentsFocus).toHaveBeenCalledOnce();

    // No leaked resize listeners after teardown.
    const boundsCallCount = v.setBounds.mock.calls.length;
    h.mainWindow.emit("resize");
    expect(v.setBounds).toHaveBeenCalledTimes(boundsCallCount);
  });

  it("loads the Vite dev entry URL in dev mode and cancels cleanly on mainWindow minimize/hide", async () => {
    const h = createHarness({ isDev: true });
    const pending = h.startPicker();
    await h.waitForReady();

    const v = h.latestView();
    expect(v.contents.loadURL).toHaveBeenCalledExactlyOnceWith(PICKER_DEV_DOCUMENT_URL);
    expect(h.protocolHandlers.has("tungstn-picker")).toBe(false);

    // screen-share-picker-ready attaches the view even if did-finish-load has not fired yet.
    await h.invokePicker("screen-share-picker-ready");
    expect(h.addChildView).toHaveBeenCalledExactlyOnceWith(v.view);

    // Minimizing mainWindow cancels the picker cleanly without stealing focus.
    h.setMainFocused(false);
    h.setMainMinimized(true);
    h.mainWindow.emit("minimize");
    await expect(pending).rejects.toThrow(SCREEN_SELECTION_CANCELLED_MESSAGE);
    expect(h.removeChildView).toHaveBeenCalledExactlyOnceWith(v.view);
    expect(h.mainWebContentsFocus).not.toHaveBeenCalled();
  });

  it("rejects picker IPC calls from mainWindow or non-main frames", async () => {
    const h = createHarness();
    const pending = h.startPicker();
    await vi.waitFor(() => expect(h.createdViews).toHaveLength(1));

    const v = h.latestView();
    const subframeEvent = {
      sender: v.contents,
      senderFrame: { url: PICKER_DOCUMENT_URL } as WebFrameMain,
    } as unknown as IpcMainInvokeEvent;

    for (const channel of [
      "screen-share-picker-ready",
      "screen-share-picker-refresh",
      "screen-share-picker-refresh-audio",
      "screen-share-picker-confirm",
      "screen-share-picker-cancel",
      "screen-share-picker-stop",
    ]) {
      await expect(h.ipcHandlers.get(channel)!(h.originEvent)).rejects.toThrow(/untrusted sender/);
      await expect(h.ipcHandlers.get(channel)!(subframeEvent)).rejects.toThrow(/untrusted sender/);
    }

    h.service.cancelActive();
    await expect(pending).rejects.toThrow(SCREEN_SELECTION_CANCELLED_MESSAGE);
  });

  it("enforces 350ms post-show grace period, foreground mainWindow, and real OS input on the picker view", async () => {
    const h = createHarness();
    const pending = h.startPicker();
    await h.waitForReady();

    const v = h.latestView();
    // Before did-finish-load / ready (shownAt === 0) -> rejected.
    await expect(
      h.invokePicker("screen-share-picker-confirm", { videoKey: "window:200:5000:11", audioKey: "none" }),
    ).rejects.toThrow(/focused picker/);

    const init = (await h.invokePicker("screen-share-picker-ready")) as PickerInitPayload;
    expect(init.state.videoCards.map((c) => c.key)).toEqual(["display:1:10", "window:200:5000:11"]);

    // Within 350ms grace -> input ignored & confirm rejected.
    h.advanceClock(100);
    v.contents.emit("before-mouse-event", {}, { type: "mouseDown" });
    await expect(
      h.invokePicker("screen-share-picker-confirm", { videoKey: "window:200:5000:11", audioKey: "none" }),
    ).rejects.toThrow(/focused picker/);

    // After 350ms grace WITHOUT any post-grace OS input -> still rejected.
    h.advanceClock(300);
    await expect(
      h.invokePicker("screen-share-picker-confirm", { videoKey: "window:200:5000:11", audioKey: "none" }),
    ).rejects.toThrow(/focused picker/);

    // Unfocused mainWindow -> rejected even after real input.
    v.contents.emit("before-input-event", {}, { type: "keyDown", isAutoRepeat: false });
    h.setMainFocused(false);
    await expect(
      h.invokePicker("screen-share-picker-confirm", { videoKey: "window:200:5000:11", audioKey: "none" }),
    ).rejects.toThrow(/focused picker/);

    // Focused mainWindow + post-grace real input -> succeeds!
    h.setMainFocused(true);
    await h.invokePicker("screen-share-picker-confirm", {
      videoKey: "window:200:5000:11",
      audioKey: "pid:5002:chrome",
    });
    await expect(pending).resolves.toBeUndefined();
    expect(h.sidecarInvoke).toHaveBeenCalledWith(
      "start_room_voice_screen_share",
      expect.objectContaining({
        sessionId: "room-1",
        config: expect.objectContaining({
          source: { kind: "windows_window", window: "200", owner_pid: 5000, process_started: "11" },
          audio_source_id: "wasapi-1-1",
        }),
      }),
    );
  });

  it("never invalidates audioCatalog during video polls, >60s wait, or mainWindow blur/focus cycles", async () => {
    vi.useFakeTimers();
    const h = createHarness();
    const pending = h.startPicker();
    await h.waitForReady();
    const v = h.latestView();
    v.contents.emit("did-finish-load");

    h.advanceClock(90_000);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.getWindowsSources.mock.calls.length).toBeGreaterThanOrEqual(4);
    expect(h.listNativeAudioCandidates).toHaveBeenCalledTimes(1);

    // Blur pauses polling (NEVER closes picker!); focus refocuses pickerView & refreshes both catalogs after 150ms debounce.
    h.setMainFocused(false);
    h.mainWindow.emit("blur");
    const callsBeforeBlur = h.getWindowsSources.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.getWindowsSources.mock.calls.length).toBe(callsBeforeBlur);
    expect(h.service.isOpen()).toBe(true);

    h.setMainFocused(true);
    h.mainWindow.emit("focus");
    expect(v.contents.focus).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(200);
    expect(h.listNativeAudioCandidates).toHaveBeenCalledTimes(2);

    v.contents.emit("before-mouse-event", {}, { type: "mouseDown" });
    await h.invokePicker("screen-share-picker-confirm", {
      videoKey: "window:200:5000:11",
      audioKey: "pid:5002:chrome",
    });
    await expect(pending).resolves.toBeUndefined();
    expect(h.sidecarInvoke).toHaveBeenCalledWith(
      "start_room_voice_screen_share",
      expect.objectContaining({
        config: expect.objectContaining({
          audio_source_id: "wasapi-2-1",
        }),
      }),
    );
  });

  it("awaits an in-flight audio refresh before committing so the latest WASAPI generation is used", async () => {
    const h = createHarness();
    const pending = h.startPicker();
    await h.waitForReady();
    h.showAndInteract();

    const slowAudio = deferred<unknown[]>();
    h.listNativeAudioCandidates.mockImplementationOnce(() => slowAudio.promise);

    const refreshPromise = h.invokePicker("screen-share-picker-refresh-audio");
    const confirmPromise = h.invokePicker("screen-share-picker-confirm", {
      videoKey: "window:200:5000:11",
      audioKey: "pid:5002:chrome",
    });

    await Promise.resolve();
    expect(h.sidecarInvoke).not.toHaveBeenCalled();

    slowAudio.resolve([
      { id: "wasapi-99-system", kind: "system_output", label: "System audio", available: true, detail: null, suggested: false, suggestion_reason: null, unavailable_reason: null },
      { id: "wasapi-99-1", kind: "application", label: "chrome (PID 5002)", available: true, detail: null, suggested: false, suggestion_reason: null, unavailable_reason: null },
    ]);

    await Promise.all([refreshPromise, confirmPromise, pending]);
    expect(h.sidecarInvoke).toHaveBeenCalledWith(
      "start_room_voice_screen_share",
      expect.objectContaining({
        config: expect.objectContaining({ audio_source_id: "wasapi-99-1" }),
      }),
    );
  });

  it("handles switch mode: Live badge, non-destructive cancel, Stop sharing sentinel, and failed switch recovery", async () => {
    const h = createHarness();
    const first = h.startPicker("room-1");
    await h.waitForReady();
    h.showAndInteract();
    await h.invokePicker("screen-share-picker-confirm", {
      videoKey: "window:200:5000:11",
      audioKey: "none",
    });
    await expect(first).resolves.toBeUndefined();
    h.sidecarInvoke.mockClear();

    const switchCancel = h.startPicker("room-1");
    await h.waitForReady();
    const initSwitch = (await h.invokePicker("screen-share-picker-ready")) as PickerInitPayload;
    expect(initSwitch.state.mode).toBe("switch");
    expect(initSwitch.state.videoCards.find((c) => c.key === "window:200:5000:11")?.isLive).toBe(true);
    await h.invokePicker("screen-share-picker-cancel");
    await expect(switchCancel).rejects.toThrow(SCREEN_SELECTION_CANCELLED_MESSAGE);
    expect(h.sidecarInvoke).not.toHaveBeenCalled();

    const switchFail = h.startPicker("room-1");
    await h.waitForReady();
    h.showAndInteract();
    h.sidecarInvoke.mockImplementation(async (command: string) => {
      if (command === "start_room_voice_screen_share") {
        throw new Error("Native screen capture failed. Select the source again; voice remains connected.");
      }
      return undefined;
    });
    await h.invokePicker("screen-share-picker-confirm", {
      videoKey: "display:1:10",
      audioKey: "none",
    });
    expect(h.sidecarInvoke).toHaveBeenCalledWith("stop_room_voice_screen_share", { sessionId: "room-1" });
    expect(h.service.isOpen()).toBe(true);
    expect(h.listNativeAudioCandidates).toHaveBeenCalledTimes(4);
    const latestState = h.latestView().states.at(-1)!;
    expect(latestState.mode).toBe("start");
    expect(latestState.status?.variant).toBe("error");
    expect(latestState.status?.message).toMatch(/select the source again/i);
    expect(latestState.status?.message).not.toMatch(/HDR/i);

    await h.invokePicker("screen-share-picker-cancel");
    await expect(switchFail).rejects.toThrow(SCREEN_SHARING_STOPPED_MESSAGE);

    h.sidecarInvoke.mockReset();
    h.sidecarInvoke.mockResolvedValue(undefined);
    const restart = h.startPicker("room-1");
    await h.waitForReady();
    h.showAndInteract();
    await h.invokePicker("screen-share-picker-confirm", { videoKey: "display:1:10", audioKey: "none" });
    await expect(restart).resolves.toBeUndefined();
    h.sidecarInvoke.mockClear();

    const stopFromSwitch = h.startPicker("room-1");
    await h.waitForReady();
    await h.invokePicker("screen-share-picker-stop");
    await expect(stopFromSwitch).rejects.toThrow(SCREEN_SHARING_STOPPED_MESSAGE);
    expect(h.sidecarInvoke).toHaveBeenCalledWith("stop_room_voice_screen_share", { sessionId: "room-1" });
  });

  it("serves pre-indexed packaged assets with strict CSP (zero unsafe-inline), enforces fail-closed permissions, and recovers from vanished audio", async () => {
    const h = createHarness({ isDev: false });
    const pending = h.startPicker();
    await h.waitForReady();
    h.showAndInteract();

    expect(PICKER_PRODUCTION_CSP).not.toContain("unsafe-inline");
    expect(PICKER_PRODUCTION_CSP).toContain("style-src 'self'");
    expect(PICKER_PRODUCTION_CSP).toContain("script-src 'self'");

    const protocolHandler = h.protocolHandlers.get("tungstn-picker")!;
    expect(protocolHandler).toBeDefined();

    const htmlRes = await protocolHandler(new Request(PICKER_DOCUMENT_URL));
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("Content-Security-Policy")).toBe(PICKER_PRODUCTION_CSP);
    expect(htmlRes.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(htmlRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(htmlRes.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(htmlRes.headers.get("Cache-Control")).toBe("no-store");

    const jsRes = await protocolHandler(new Request("tungstn-picker://picker/assets/picker-abc.js"));
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get("Content-Type")).toBe("text/javascript; charset=utf-8");
    expect(jsRes.headers.get("Content-Security-Policy")).toBeNull();

    const cssRes = await protocolHandler(new Request("tungstn-picker://picker/assets/picker-abc.css"));
    expect(cssRes.status).toBe(200);
    expect(cssRes.headers.get("Content-Type")).toBe("text/css; charset=utf-8");

    const fontRes = await protocolHandler(new Request("tungstn-picker://picker/assets/fonts/inter.woff2"));
    expect(fontRes.status).toBe(200);
    expect(fontRes.headers.get("Content-Type")).toBe("font/woff2");

    // Unindexed files (main index.html, disallowed extension, traversal, backslash, query) must 404 with strict headers.
    for (const blockedUrl of [
      "tungstn-picker://picker/index.html",
      "tungstn-picker://picker/assets/secret.txt",
      "tungstn-picker://picker/assets/../index.html",
      "tungstn-picker://picker/assets\\..\\screen-share-picker.html",
      "tungstn-picker://picker/assets/a%2fb.js",
      "tungstn-picker://picker/screen-share-picker.html?v=1",
    ]) {
      const res = await protocolHandler(new Request(blockedUrl));
      expect(res.status, blockedUrl).toBe(404);
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
      expect(res.headers.get("Cache-Control")).toBe("no-store");
    }

    // Even if an un-normalized raw URL with dot-segments reaches the handler directly, it must 404.
    for (const rawBlockedUrl of [
      "tungstn-picker://picker/assets/../screen-share-picker.html",
      "tungstn-picker://picker/assets/%2e%2e/screen-share-picker.html",
    ]) {
      const res = await protocolHandler({
        url: rawBlockedUrl,
        method: "GET",
        headers: new Headers(),
      } as unknown as Request);
      expect(res.status, rawBlockedUrl).toBe(404);
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
      expect(res.headers.get("Cache-Control")).toBe("no-store");
    }

    // Foreign Origin / Referer / Sec-Fetch-Site must be rejected with 403 and strict headers.
    for (const req of [
      new Request("tungstn-picker://picker/assets/picker-abc.js", {
        headers: { Origin: "https://evil.example" },
      }),
      new Request("tungstn-picker://picker/assets/picker-abc.js", {
        headers: { Origin: "tungstn-app://renderer" },
      }),
      new Request("tungstn-picker://picker/assets/picker-abc.js", {
        headers: { Referer: "https://evil.example/page" },
      }),
      new Request("tungstn-picker://picker/assets/picker-abc.js", {
        headers: { "Sec-Fetch-Site": "cross-site" },
      }),
      new Request("tungstn-picker://picker/assets/picker-abc.js", {
        headers: { "Sec-Fetch-Site": "none" },
      }),
      new Request(PICKER_DOCUMENT_URL, {
        headers: { "Sec-Fetch-Site": "none", "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty" },
      }),
    ]) {
      const res = await protocolHandler(req);
      expect(res.status).toBe(403);
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
      expect(res.headers.get("Cache-Control")).toBe("no-store");
    }

    // Legitimate Chromium Fetch metadata (same-origin module & top-level document navigation) succeeds.
    const sameOriginModuleRes = await protocolHandler(
      new Request("tungstn-picker://picker/assets/picker-abc.js", {
        headers: { Origin: PICKER_ORIGIN, "Sec-Fetch-Site": "same-origin" },
      }),
    );
    expect(sameOriginModuleRes.status).toBe(200);
    const navDocRes = await protocolHandler(
      new Request(PICKER_DOCUMENT_URL, {
        headers: { "Sec-Fetch-Site": "none", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document" },
      }),
    );
    expect(navDocRes.status).toBe(200);

    const methodNotAllowedRes = await protocolHandler(new Request(PICKER_DOCUMENT_URL, { method: "POST" }));
    expect(methodNotAllowedRes.status).toBe(405);
    expect(methodNotAllowedRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(methodNotAllowedRes.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(methodNotAllowedRes.headers.get("Cache-Control")).toBe("no-store");

    // Fail-closed browser permissions & display-media on picker session.
    expect(h.setPermissionRequestHandler).toHaveBeenCalledOnce();
    const permCb = vi.fn();
    h.setPermissionRequestHandler.mock.calls[0]![0]({}, "media", permCb);
    expect(permCb).toHaveBeenCalledExactlyOnceWith(false);
    expect(h.setPermissionCheckHandler).toHaveBeenCalledOnce();
    expect(h.setPermissionCheckHandler.mock.calls[0]![0]()).toBe(false);
    expect(h.setDisplayMediaRequestHandler).toHaveBeenCalledOnce();
    const displayCb = vi.fn();
    h.setDisplayMediaRequestHandler.mock.calls[0]![0]({}, displayCb);
    expect(displayCb).toHaveBeenCalledExactlyOnceWith({});

    // Vanished audio key recovery.
    await h.invokePicker("screen-share-picker-confirm", {
      videoKey: "window:200:5000:11",
      audioKey: "pid:9999:exitedapp",
    });
    expect(h.service.isOpen()).toBe(true);
    expect(h.sidecarInvoke).not.toHaveBeenCalled();
    const recovery = h.latestView().states.at(-1)!;
    expect(recovery.suggestedAudioKey).toBe("none");
    expect(recovery.suggestedAudioNonce).toBe(1);
    expect(recovery.status?.message).toMatch(/closed before audio could start/i);

    h.service.cancelActive();
    await expect(pending).rejects.toThrow(SCREEN_SELECTION_CANCELLED_MESSAGE);
    expect(h.latestView().destroyed()).toBe(true);
  });

  it("downgrades switch mode on external share stop, cancels on session end, and stops leaked mid-start captures", async () => {
    const h = createHarness();

    const first = h.startPicker("room-1");
    await h.waitForReady();
    h.showAndInteract();
    await h.invokePicker("screen-share-picker-confirm", {
      videoKey: "window:200:5000:11",
      audioKey: "none",
    });
    await expect(first).resolves.toBeUndefined();
    h.sidecarInvoke.mockClear();

    const switchAttempt = h.startPicker("room-1");
    await h.waitForReady();
    expect(h.latestView().states.at(-1)?.mode).toBe("switch");
    h.service.noteShareStopped("room-1");
    const downgraded = h.latestView().states.at(-1)!;
    expect(downgraded.mode).toBe("start");
    expect(downgraded.activeSourceKey).toBeNull();
    expect(downgraded.videoCards.every((c) => !c.isLive)).toBe(true);

    h.service.noteSessionEnded("room-1");
    await expect(switchAttempt).rejects.toThrow(SCREEN_SELECTION_CANCELLED_MESSAGE);
    expect(h.service.isOpen()).toBe(false);

    const inFlightStart = deferred<void>();
    h.sidecarInvoke.mockImplementation((command: string) => {
      if (command === "start_room_voice_screen_share") return inFlightStart.promise;
      return Promise.resolve(undefined);
    });
    const midCancel = h.startPicker("room-2");
    await h.waitForReady();
    h.showAndInteract();
    const confirmPromise = h.invokePicker("screen-share-picker-confirm", {
      videoKey: "display:1:10",
      audioKey: "none",
    });
    await vi.waitFor(() => {
      expect(h.sidecarInvoke).toHaveBeenCalledWith("start_room_voice_screen_share", expect.anything());
    });
    h.service.cancelActive();
    await expect(midCancel).rejects.toThrow(SCREEN_SELECTION_CANCELLED_MESSAGE);

    inFlightStart.resolve();
    await confirmPromise;
    expect(h.sidecarInvoke).toHaveBeenCalledWith("stop_room_voice_screen_share", { sessionId: "room-2" });
  });

  it("cleans up cleanly on loadURL failure, did-fail-load, render-process-gone, fullscreen/unmaximize, and cancelActive after failed switch", async () => {
    const h = createHarness({ isDev: false });
    const mainWindowEvents = [
      "resize",
      "maximize",
      "unmaximize",
      "enter-full-screen",
      "leave-full-screen",
      "blur",
      "focus",
      "hide",
      "minimize",
      "closed",
    ] as const;

    // 1) did-fail-load (main frame only, ignoring -3 & subframe) rejects invokeStart and leaks zero listeners.
    const pendingLoadFail = h.startPicker("room-load-fail");
    const v1 = h.latestView();
    v1.contents.emit("did-fail-load", {}, -3, "ERR_ABORTED", PICKER_DOCUMENT_URL, true);
    v1.contents.emit("did-fail-load", {}, -2, "ERR_FAILED", PICKER_DOCUMENT_URL, false);
    expect(h.service.isOpen()).toBe(true);
    v1.contents.emit("did-fail-load", {}, -2, "ERR_FAILED", PICKER_DOCUMENT_URL, true);
    await expect(pendingLoadFail).rejects.toThrow(/Could not load the screen-share picker/);
    expect(h.service.isOpen()).toBe(false);
    expect(v1.destroyed()).toBe(true);
    for (const evt of mainWindowEvents) {
      expect(h.mainWindow.listenerCount(evt), evt).toBe(0);
    }

    // 1b) loadURL promise rejection also tears down cleanly without hanging or leaking listeners.
    h.failNextLoadUrl(new Error("ERR_CONNECTION_REFUSED"));
    const pendingReject = h.startPicker("room-load-reject");
    await expect(pendingReject).rejects.toThrow(/Could not load the screen-share picker/);
    expect(h.service.isOpen()).toBe(false);
    for (const evt of mainWindowEvents) {
      expect(h.mainWindow.listenerCount(evt), evt).toBe(0);
    }

    // 2) render-process-gone tears down view and listeners cleanly without hanging.
    const pendingCrash = h.startPicker("room-crash");
    await h.waitForReady();
    const v2 = h.latestView();
    v2.contents.emit("did-finish-load");
    expect(h.addChildView).toHaveBeenCalledWith(v2.view);

    // Syncs bounds on unmaximize, enter-full-screen, and leave-full-screen.
    h.setContentBounds({ x: 0, y: 0, width: 1024, height: 700 });
    h.mainWindow.emit("unmaximize");
    expect(v2.setBounds).toHaveBeenLastCalledWith({ x: 0, y: 0, width: 1024, height: 700 });
    h.setContentBounds({ x: 0, y: 0, width: 1920, height: 1080 });
    h.mainWindow.emit("enter-full-screen");
    expect(v2.setBounds).toHaveBeenLastCalledWith({ x: 0, y: 0, width: 1920, height: 1080 });
    h.setContentBounds({ x: 0, y: 0, width: 1280, height: 800 });
    h.mainWindow.emit("leave-full-screen");
    expect(v2.setBounds).toHaveBeenLastCalledWith({ x: 0, y: 0, width: 1280, height: 800 });

    v2.contents.emit("render-process-gone", {}, { reason: "crashed" });
    await expect(pendingCrash).rejects.toThrow(SCREEN_SELECTION_CANCELLED_MESSAGE);
    expect(h.removeChildView).toHaveBeenCalledWith(v2.view);
    expect(h.service.isOpen()).toBe(false);
    for (const evt of mainWindowEvents) {
      expect(h.mainWindow.listenerCount(evt), evt).toBe(0);
    }

    // 3) cancelActive() after a failed switch preserves SCREEN_SHARING_STOPPED_MESSAGE.
    const initial = h.startPicker("room-switch-cancel");
    await h.waitForReady();
    h.showAndInteract();
    await h.invokePicker("screen-share-picker-confirm", {
      videoKey: "display:1:10",
      audioKey: "none",
    });
    await expect(initial).resolves.toBeUndefined();

    h.sidecarInvoke.mockImplementation(async (command: string) => {
      if (command === "start_room_voice_screen_share") {
        throw new Error("Hardware encoding is unavailable or busy for this codec and configuration.");
      }
      return undefined;
    });
    const switchAttempt = h.startPicker("room-switch-cancel");
    await h.waitForReady();
    h.showAndInteract();
    await h.invokePicker("screen-share-picker-confirm", {
      videoKey: "window:200:5000:11",
      audioKey: "none",
    });
    expect(h.service.isOpen()).toBe(true);
    expect(h.latestView().states.at(-1)?.status?.message).toMatch(/Hardware video encoding/i);
    h.service.cancelActive();
    await expect(switchAttempt).rejects.toThrow(SCREEN_SHARING_STOPPED_MESSAGE);
  });

  it("streams Wave 1 sources before previews finish, signals picker visibility in lockstep with attach/close, and caches positive capabilities across opens", async () => {
    const h = createHarness();
    const pendingPreviews = deferred<DesktopCapturerSource[]>();
    const pendingAudio = deferred<unknown[]>();
    h.getDesktopPreviews.mockReturnValueOnce(pendingPreviews.promise);
    h.listNativeAudioCandidates.mockReturnValueOnce(pendingAudio.promise);

    const firstAttempt = h.startPicker("room-wave");
    const v1 = h.createdViews[0]!;
    expect(h.mainWebContentsSend).not.toHaveBeenCalled();

    // Attaching view emits windows-screen-share-picker-visible: true in lockstep.
    await h.invokePicker("screen-share-picker-ready");
    expect(h.addChildView).toHaveBeenCalledTimes(1);
    expect(h.mainWebContentsSend).toHaveBeenCalledWith(
      WINDOWS_SCREEN_SHARE_PICKER_VISIBLE_CHANNEL,
      true,
    );

    // Wave 1: video cards are already pushed while desktopCapturer previews & WASAPI audio are still pending.
    await vi.waitFor(() => {
      const latest = v1.states.at(-1);
      expect(latest?.hasLoadedVideo).toBe(true);
      expect(latest?.hasLoadedPreviews).toBe(false);
      expect(latest?.hasLoadedAudio).toBe(false);
      expect(latest?.videoCards.length).toBeGreaterThan(0);
      expect(latest?.videoCards.every((card) => card.thumbnailDataUrl === null)).toBe(true);
    });

    // Wave 2: resolving desktopCapturer merges thumbnails & marks hasLoadedPreviews = true.
    pendingPreviews.resolve([
      makePreview("screen:1:0", "d1", "data:image/png;base64,SCREEN1", ""),
      makePreview("window:200:0", "", "data:image/png;base64,WIN200", "data:image/png;base64,ICO200"),
    ]);
    await vi.waitFor(() => {
      const latest = v1.states.at(-1);
      expect(latest?.hasLoadedPreviews).toBe(true);
      expect(latest?.videoCards.some((card) => card.thumbnailDataUrl === "data:image/png;base64,WIN200")).toBe(true);
    });

    // Wave 3: resolving WASAPI audio flips hasLoadedAudio = true without clearing previews.
    pendingAudio.resolve([
      { id: "wasapi-1-system", kind: "system_output", label: "System audio", available: true, detail: null, suggested: false, suggestion_reason: null, unavailable_reason: null },
    ]);
    await vi.waitFor(() => {
      const latest = v1.states.at(-1);
      expect(latest?.hasLoadedAudio).toBe(true);
      expect(latest?.hasLoadedPreviews).toBe(true);
    });
    expect(h.getCapabilities).toHaveBeenCalledTimes(1);

    // Closing emits windows-screen-share-picker-visible: false and restores main WebContents focus + active state.
    await h.invokePicker("screen-share-picker-cancel");
    await expect(firstAttempt).rejects.toThrow(SCREEN_SELECTION_CANCELLED_MESSAGE);
    expect(h.mainWebContentsSend).toHaveBeenCalledWith(
      WINDOWS_SCREEN_SHARE_PICKER_VISIBLE_CHANNEL,
      false,
    );
    expect(h.mainFocusOnWebView).toHaveBeenCalled();
    expect(h.mainWebContentsFocus).toHaveBeenCalled();
    expect(h.mainWebContentsSend).toHaveBeenCalledWith("window-active-changed", true);

    // Second open reuses cached positive capabilities without re-spawning the encoder probe.
    const secondAttempt = h.startPicker("room-wave");
    await h.invokePicker("screen-share-picker-ready");
    await vi.waitFor(() => {
      expect(h.createdViews[1]!.states.at(-1)?.hasLoadedPreviews).toBe(true);
    });
    expect(h.getCapabilities).toHaveBeenCalledTimes(1);
    await h.invokePicker("screen-share-picker-cancel");
    await expect(secondAttempt).rejects.toThrow(SCREEN_SELECTION_CANCELLED_MESSAGE);
  });

  it("verifies built dist/screen-share-picker.html CSP and resolves every referenced asset through both session lock and protocol handler", async () => {
    const distDir = path.resolve(process.cwd(), "dist");
    const builtHtmlPath = path.join(distDir, "screen-share-picker.html");
    if (!fs.existsSync(builtHtmlPath)) {
      return;
    }

    const html = fs.readFileSync(builtHtmlPath, "utf8");
    const cspMatch = /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/i.exec(html);
    expect(cspMatch?.[1]).toBe(PICKER_PRODUCTION_CSP);
    expect(cspMatch?.[1]).toContain("style-src 'self'");
    expect(cspMatch?.[1]).not.toContain("unsafe-inline");

    let beforeRequest: ((
      details: { url: string; method: string; resourceType: string },
      cb: (response: { cancel?: boolean }) => void,
    ) => void) | null = null;
    const fakeSession = {
      webRequest: {
        onBeforeRequest: (
          listener: (
            details: { url: string; method: string; resourceType: string },
            cb: (response: { cancel?: boolean }) => void,
          ) => void,
        ) => {
          beforeRequest = listener;
        },
      },
    } as unknown as Session;
    registerScreenSharePickerSessionLock(fakeSession, {
      isDev: false,
      allowedDocumentUrl: PICKER_DOCUMENT_URL,
      allowedAssetOrigin: PICKER_ORIGIN,
      allowedAssetPathPrefix: PICKER_ASSET_PATH_PREFIX,
    });

    const handler = createPickerAssetHandler(distDir);
    const docCb = vi.fn();
    beforeRequest!({ url: PICKER_DOCUMENT_URL, method: "GET", resourceType: "mainFrame" }, docCb);
    expect(docCb).toHaveBeenCalledWith({ cancel: false });
    const docRes = await handler(
      new Request(PICKER_DOCUMENT_URL, {
        headers: { "Sec-Fetch-Site": "none", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document" },
      }),
    );
    expect(docRes.status).toBe(200);
    expect(docRes.headers.get("Content-Security-Policy")).toBe(PICKER_PRODUCTION_CSP);

    const refs = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]!);
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) {
      const resolvedUrl = new URL(ref, PICKER_DOCUMENT_URL).href;
      const resourceType = ref.endsWith(".css") ? "stylesheet" : "script";
      const cb = vi.fn();
      beforeRequest!({ url: resolvedUrl, method: "GET", resourceType }, cb);
      expect(cb, resolvedUrl).toHaveBeenCalledWith({ cancel: false });

      const assetRes = await handler(
        new Request(resolvedUrl, {
          headers: { Origin: PICKER_ORIGIN, "Sec-Fetch-Site": "same-origin" },
        }),
      );
      expect(assetRes.status, resolvedUrl).toBe(200);
    }
  });
});
