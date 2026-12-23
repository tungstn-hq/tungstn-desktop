import type { BrowserWindow, DisplayMediaRequestHandlerHandlerRequest, IpcMainInvokeEvent, WebFrameMain } from "electron";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DisplayMediaService } from "./display-media";
import { APP_DOCUMENT_URL, isTrustedAppFrame } from "./security";
import type { WindowsScreenSharePickerService } from "./windows-screen-share-picker";

const mocks = vi.hoisted(() => ({ register: vi.fn(), sources: vi.fn(), prompt: vi.fn(), handle: vi.fn() }));
vi.mock("electron", () => ({
  session: { defaultSession: { setDisplayMediaRequestHandler: mocks.register } },
  desktopCapturer: { getSources: mocks.sources },
  ipcMain: { handle: mocks.handle },
  dialog: { showMessageBox: mocks.prompt },
  screen: { getAllDisplays: () => [] },
}));
vi.mock("./macos-window-identities", () => ({ getMacosWindowIdentities: async () => new Map() }));

describe("production display media request handler", () => {
  beforeEach(() => vi.resetAllMocks());

  function fixture(platform: NodeJS.Platform = "linux") {
    const frame = { url: APP_DOCUMENT_URL, detached: false, isDestroyed: () => false } as WebFrameMain;
    const focused = vi.fn(() => true);
    const trusted = vi.fn(() => true);
    const listNativeAudio = vi.fn(async (): Promise<unknown> => [{ id: "worker-id", available: true, label: "Playing application" }]);
    const win = { isDestroyed: () => false, isVisible: () => true, isFocused: focused, isMinimized: () => false,
      webContents: { id: 5, isDestroyed: () => false, mainFrame: frame } } as unknown as BrowserWindow;
    const event = { sender: win.webContents, senderFrame: frame };
    const gesture = vi.fn(() => true);
    const service = new DisplayMediaService({
      isTrustedIpcSender: trusted, takeGesture: gesture, getMainWindow: () => win, listNativeAudioCandidates: listNativeAudio,
      isWaylandSession: false,
      isTrustedFrame: (candidate) => isTrustedAppFrame(candidate, win, { isDev: false }),
      platform,
    });
    service.registerIpc();
    service.registerDisplayMediaRequestHandler();
    const handler = mocks.register.mock.calls[0][0] as (request: DisplayMediaRequestHandlerHandlerRequest, callback: (result: unknown) => void) => void;
    const request = { frame, securityOrigin: "tungstn-app://renderer", audioRequested: false, videoRequested: true, userGesture: true } as DisplayMediaRequestHandlerHandlerRequest;
    const invoke = (name: string, ...args: unknown[]) => mocks.handle.mock.calls.find(([channel]) => channel === name)![1](event, ...args);
    const list = () => invoke("list-display-media-sources");
    const source = { id: "screen:1:0", name: "Screen", display_id: "", thumbnail: { isEmpty: () => true } };
    mocks.sources.mockResolvedValue([source]);
    mocks.prompt.mockResolvedValue({ response: 1 });
    const startAudio = (sessionId: string, audioReference: string | null) =>
      service.prepareNativeScreenShareArgs(event as IpcMainInvokeEvent, "start_room_voice_screen_share",
        { sessionId, config: { source: null, audio_source_id: audioReference } }, platform);
    return { frame, handler, request, list, source, service, gesture, focused, trusted, listNativeAudio, invoke, startAudio, event };
  }

  it("denies capture without a selection and performs no desktop enumeration", () => {
    const { handler, request } = fixture();
    const callback = vi.fn();
    handler(request, callback);
    expect(callback).toHaveBeenCalledExactlyOnceWith({});
    expect(mocks.sources).not.toHaveBeenCalled();
  });

  it("requires native authorization to show previews and consumes an explicit choice once", async () => {
    const { handler, request, list, source, service } = fixture();
    await list();
    expect(mocks.prompt).toHaveBeenCalledOnce();
    expect(() => service.setSourceSelection({ sourceId: "unknown", includeAudio: false })).toThrow();
    service.setSourceSelection({ sourceId: source.id, includeAudio: false });
    const callback = vi.fn();
    handler(request, callback);
    handler(request, callback);
    expect(callback.mock.calls).toEqual([[{ video: source }], [{}]]);
  });

  it("retires a cancelled native prompt and its selected source by attempt", async () => {
    const { invoke, source, service, handler, request } = fixture();
    let answer!: (result: { response: number }) => void;
    mocks.prompt.mockReturnValueOnce(new Promise(resolve => { answer = resolve; }));
    const showing = invoke("list-display-media-sources", "initial");
    await invoke("release-native-screen-share-sources", "initial");
    answer({ response: 1 });
    await expect(showing).rejects.toThrow();
    await invoke("list-display-media-sources", "next");
    await invoke("release-native-screen-share-sources", "initial");
    service.setSourceSelection({ sourceId: source.id, includeAudio: false, pickerAttemptId: "next" });
    await invoke("release-native-screen-share-sources", "next");
    const callback = vi.fn();
    handler(request, callback);
    expect(callback).toHaveBeenCalledExactlyOnceWith({});
  });

  it("grants one listed audio stream only after its chosen display starts", async () => {
    const { invoke, service, source, handler, request } = fixture();
    const list = vi.spyOn(service, "listApplicationAudioStreams").mockResolvedValue([{
      id: "stream-8", name: "Audio", applicationName: null, processId: null, binary: null, sinkInputIndex: 8,
    }]);
    const prepared = vi.spyOn(service, "prepareApplicationAudioCapture").mockResolvedValue({
      sourceName: "fixture", sourceDescription: "Audio", useDefaultDevice: false,
    });
    const claim = (streamId: string) => invoke("prepare-application-audio-capture", { streamId });
    await expect(invoke("list-application-audio-streams")).rejects.toThrow();
    expect(list).not.toHaveBeenCalled();
    await invoke("list-display-media-sources", "next");
    await invoke("list-application-audio-streams");
    service.setSourceSelection({ sourceId: source.id, includeAudio: false, pickerAttemptId: "next", applicationAudioStreamId: "stream-8" });
    await expect(claim("stream-8")).rejects.toThrow();
    handler(request, vi.fn());
    await expect(claim("stream-7")).rejects.toThrow();
    await claim("stream-8");
    await expect(claim("stream-8")).rejects.toThrow();
    expect(prepared).toHaveBeenCalledExactlyOnceWith("stream-8");
  });

  const scope = { sessionId: "room-1", attemptId: "native-picker-1" };
  const audioChannel = "list-native-screen-audio-candidates";

  it("requires a valid native scope, trusted sender, foreground focus, and gesture before worker discovery", async () => {
    const { invoke, focused, trusted, gesture, listNativeAudio } = fixture();
    for (const invalid of [undefined, "web-picker", { sessionId: "room-1" }, { attemptId: "picker" }]) {
      await expect(invoke(audioChannel, invalid)).rejects.toThrow();
    }
    trusted.mockReturnValueOnce(false);
    await expect(invoke(audioChannel, scope)).rejects.toThrow();
    focused.mockReturnValueOnce(false);
    await expect(invoke(audioChannel, scope)).rejects.toThrow();
    gesture.mockReturnValueOnce(false);
    await expect(invoke(audioChannel, scope)).rejects.toThrow();
    expect(mocks.prompt).not.toHaveBeenCalled();
    expect(listNativeAudio).not.toHaveBeenCalled();
  });

  it("refreshes audio for the approved session and attempt without prompting or enumerating previews", async () => {
    const { invoke, gesture, listNativeAudio } = fixture();
    const [first] = await invoke(audioChannel, scope);
    expect(first).toMatchObject({ label: "Playing application", available: true });
    expect(first.id).not.toBe("worker-id");
    gesture.mockReturnValue(false);
    await expect(invoke(audioChannel, { ...scope, sessionId: "different-room" })).rejects.toThrow();
    await expect(invoke(audioChannel, { ...scope, attemptId: "different-picker" })).rejects.toThrow();
    const [refreshed] = await invoke(audioChannel, scope);
    expect(refreshed.id).not.toBe(first.id);
    await invoke("release-native-screen-share-sources", scope);
    await expect(invoke(audioChannel, scope)).rejects.toThrow();
    expect(listNativeAudio.mock.calls).toEqual([["room-1"], ["room-1"]]);
    expect(mocks.prompt).not.toHaveBeenCalled();
    expect(mocks.sources).not.toHaveBeenCalled();
  });

  it("resolves one available native audio reference for the same focused picker and session", async () => {
    const { invoke, startAudio, focused, gesture, listNativeAudio } = fixture();
    const [retired] = await invoke(audioChannel, scope);
    await invoke("release-native-screen-share-sources", scope);
    expect(() => startAudio(scope.sessionId, retired.id)).toThrow();
    listNativeAudio.mockResolvedValueOnce([
      { id: "worker-id", available: true }, { id: "offline", available: false },
    ]);
    const [fresh, unavailable] = await invoke(audioChannel, { ...scope, attemptId: "later" });
    for (const reference of [retired.id, unavailable.id, "worker-id"]) {
      expect(() => startAudio(scope.sessionId, reference)).toThrow();
    }
    expect(() => startAudio("different-room", fresh.id)).toThrow();
    focused.mockReturnValueOnce(false);
    expect(() => startAudio(scope.sessionId, fresh.id)).toThrow();
    gesture.mockReturnValueOnce(false);
    expect(() => startAudio(scope.sessionId, fresh.id)).toThrow();
    expect(startAudio(scope.sessionId, fresh.id)).toMatchObject({ config: { audio_source_id: "worker-id" } });
    expect(() => startAudio(scope.sessionId, fresh.id)).toThrow();

    const [unused] = await invoke(audioChannel, scope);
    focused.mockReturnValueOnce(false);
    expect(() => startAudio(scope.sessionId, null)).toThrow(/focused/);
    expect(startAudio(scope.sessionId, null)).toMatchObject({ config: { audio_source_id: null } });
    expect(() => startAudio(scope.sessionId, unused.id)).toThrow();
  });

  it("rechecks the foreground immediately before starting display discovery after native approval", async () => {
    const { invoke, focused } = fixture();
    focused.mockReturnValueOnce(true).mockReturnValueOnce(true).mockReturnValue(false);
    await expect(invoke("list-display-media-sources", "prompt-attempt")).rejects.toThrow("expired");
    expect(mocks.prompt).toHaveBeenCalledOnce();
    expect(mocks.sources).not.toHaveBeenCalled();
  });

  it("rechecks the foreground immediately before starting native audio discovery", async () => {
    const { invoke, focused, listNativeAudio } = fixture();
    focused.mockReturnValueOnce(true).mockReturnValue(false);
    await expect(invoke(audioChannel, scope)).rejects.toThrow("expired");
    expect(mocks.prompt).not.toHaveBeenCalled();
    expect(listNativeAudio).not.toHaveBeenCalled();
  });

  it.each(["cancel", "focus", "document", "sender", "expire", "replace"])(
    "withholds native audio results when the original grant changes during discovery (%s)",
    async (reason) => {
      const { invoke, service, focused, trusted, listNativeAudio } = fixture();
      let complete!: (sources: unknown[]) => void;
      let started!: () => void;
      const discovering = new Promise<void>(resolve => { started = resolve; });
      listNativeAudio.mockImplementationOnce(() => {
        started();
        return new Promise(resolve => { complete = resolve; });
      });
      const pending = invoke(audioChannel, scope);
      await discovering;
      const refresh = invoke(audioChannel, scope);
      await Promise.resolve();
      expect(listNativeAudio).toHaveBeenCalledOnce();
      if (reason === "cancel") await invoke("release-native-screen-share-sources", scope);
      if (reason === "focus") focused.mockReturnValue(false);
      if (reason === "document") service.documentChanged();
      if (reason === "sender") trusted.mockReturnValue(false);
      if (reason === "expire") vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_001);
      if (reason === "replace") {
        await invoke("release-native-screen-share-sources", scope);
        await invoke(audioChannel, scope);
      }
      try {
        complete([{ label: "Playing application" }]);
        await Promise.all([pending, refresh].map(result => expect(result).rejects.toThrow()));
      } finally {
        vi.restoreAllMocks();
      }
    },
  );

  it("withholds previews when consent is denied, cancelled, or gesture is missing", async () => {
    const { invoke, list, gesture } = fixture();
    mocks.prompt.mockResolvedValueOnce({ response: 0 });
    await expect(list()).rejects.toThrow(/not authorized/);
    let answer!: (result: { response: number }) => void;
    mocks.prompt.mockReturnValueOnce(new Promise(resolve => { answer = resolve; }));
    const pending = invoke("list-display-media-sources", "cancelled-attempt");
    await invoke("release-native-screen-share-sources", "cancelled-attempt");
    answer({ response: 1 });
    await expect(pending).rejects.toThrow(/not authorized/);
    gesture.mockReturnValue(false);
    await expect(list()).rejects.toThrow();
    expect(mocks.sources).not.toHaveBeenCalled();
  });

  it.each(["darwin", "linux"] as const)(
    "skips the preview confirmation modal for %s audio discovery while still enforcing sender, focus, gesture, preview prompt isolation, and one-time audio tokens",
    async (platform) => {
      const { invoke, startAudio, focused, trusted, gesture, listNativeAudio } = fixture(platform);
      trusted.mockReturnValueOnce(false);
      await expect(invoke(audioChannel, scope)).rejects.toThrow(/untrusted/);
      focused.mockReturnValueOnce(false);
      await expect(invoke(audioChannel, scope)).rejects.toThrow(/focused/);
      gesture.mockReturnValueOnce(false);
      await expect(invoke(audioChannel, scope)).rejects.toThrow(/picker/);
      expect(listNativeAudio).not.toHaveBeenCalled();

      const [candidate] = await invoke(audioChannel, scope);
      expect(mocks.prompt).not.toHaveBeenCalled();
      expect(candidate.id).not.toBe("worker-id");

      // An audio-only grant must leave authorizedForDisplayPreviews = false so listing display
      // thumbnails STILL requires the explicit preview confirmation modal.
      if (platform === "linux") {
        await expect(invoke("list-display-media-sources", scope)).rejects.toThrow(/unavailable/);
        expect(mocks.prompt).not.toHaveBeenCalled();
      }
      mocks.prompt.mockResolvedValueOnce({ response: 0 });
      const previewScope = platform === "darwin" ? scope : "web-picker-1";
      await expect(invoke("list-display-media-sources", previewScope)).rejects.toThrow(/not authorized/);
      expect(mocks.prompt).toHaveBeenCalledOnce();
      expect(mocks.sources).not.toHaveBeenCalled();

      // Fresh audio listing works without prompt, and start_room_voice_screen_share accepts source: null with/without audio.
      const [fresh] = await invoke(audioChannel, { ...scope, attemptId: `${platform}-2` });
      expect(mocks.prompt).toHaveBeenCalledOnce();
      gesture.mockReturnValueOnce(false);
      expect(() => startAudio(scope.sessionId, fresh.id)).toThrow(/focused picker/);
      expect(startAudio(scope.sessionId, fresh.id)).toMatchObject({
        sessionId: scope.sessionId,
        config: { source: null, audio_source_id: "worker-id" },
      });
      // Token is single-use.
      expect(() => startAudio(scope.sessionId, fresh.id)).toThrow(/Select a source/);

      // Unfocused renderer cannot pop an unsolicited OS system picker even for video-only.
      focused.mockReturnValueOnce(false);
      expect(() => startAudio(scope.sessionId, null)).toThrow(/focused/);

      // Video-only system picker works when focused without a prior audio grant and consumes unused tokens.
      const [unused] = await invoke(audioChannel, { ...scope, attemptId: `${platform}-3` });
      expect(startAudio(scope.sessionId, null)).toMatchObject({
        sessionId: scope.sessionId,
        config: { source: null, audio_source_id: null },
      });
      expect(() => startAudio(scope.sessionId, unused.id)).toThrow(/Select a source/);
    },
  );

  it("coalesces concurrent prompted display-media authorization calls for the exact same scope and rejects different scopes", async () => {
    const { invoke } = fixture("linux");
    let answer!: (result: { response: number }) => void;
    mocks.prompt.mockReturnValueOnce(new Promise(resolve => { answer = resolve; }));

    const first = invoke("list-display-media-sources", "prompt-scope-1");
    const second = invoke("list-display-media-sources", "prompt-scope-1");
    const differentScope = invoke("list-display-media-sources", "other-attempt");
    await expect(differentScope).rejects.toThrow(/picker/);
    expect(mocks.prompt).toHaveBeenCalledOnce();

    answer({ response: 1 });
    const [firstSources, secondSources] = await Promise.all([first, second]);
    expect(firstSources).toEqual(secondSources);
    expect(mocks.sources).toHaveBeenCalledOnce();
  });

  it("rejects missing frames and same-URL subframes despite an app-like origin", () => {
    const { handler, request, frame } = fixture();
    for (const candidate of [null, { ...frame }]) {
      const callback = vi.fn();
      handler({ ...request, frame: candidate as WebFrameMain | null }, callback);
      expect(callback).toHaveBeenCalledExactlyOnceWith({});
    }
    expect(mocks.sources).not.toHaveBeenCalled();
  });

  it("enforces Windows trusted picker boundaries, fail-closed args, and blur/revoke lifecycle", async () => {
    const frame = { url: APP_DOCUMENT_URL, detached: false, isDestroyed: () => false } as WebFrameMain;
    const focused = vi.fn(() => true);
    const trusted = vi.fn(() => true);
    const gesture = vi.fn(() => true);
    const win = {
      isDestroyed: () => false,
      isVisible: () => true,
      isFocused: focused,
      isMinimized: () => false,
      webContents: { id: 9, isDestroyed: () => false, mainFrame: frame },
    } as unknown as BrowserWindow;
    const event = { sender: win.webContents, senderFrame: frame } as unknown as IpcMainInvokeEvent;

    let pickerOpen = false;
    const windowsPicker = {
      isOpen: vi.fn(() => pickerOpen),
      invokeStart: vi.fn(async () => "started"),
      cancelActive: vi.fn(() => { pickerOpen = false; }),
      noteShareStopped: vi.fn(),
      clearActiveShares: vi.fn(),
    } as unknown as WindowsScreenSharePickerService;

    const service = new DisplayMediaService({
      isTrustedIpcSender: trusted,
      takeGesture: gesture,
      getMainWindow: () => win,
      listNativeAudioCandidates: vi.fn(async () => []),
      isWaylandSession: false,
      isTrustedFrame: (candidate) => isTrustedAppFrame(candidate, win, { isDev: false }),
      windowsPicker,
      platform: "win32",
    });
    service.registerIpc();
    const invoke = (name: string, ...args: unknown[]) =>
      mocks.handle.mock.calls.find(([channel]) => channel === name)![1](event, ...args);

    expect(service.getCaptureConfig()).toMatchObject({ usesTrustedNativePickerWindow: true });

    // Main renderer cannot enumerate native Windows sources or audio candidates directly.
    await expect(invoke("list-display-media-sources", scope)).rejects.toThrow(/Windows trusted picker/);
    await expect(invoke("list-native-screen-audio-candidates", scope)).rejects.toThrow(/trusted picker/);
    expect(mocks.prompt).not.toHaveBeenCalled();
    expect(mocks.sources).not.toHaveBeenCalled();

    const sidecarInvoke = vi.fn(async () => undefined);
    const validArgs = { sessionId: "room-1", config: { source: null, audio_source_id: null } };

    // Fail-closed sender, foreground, gesture, and forged source/audio checks.
    trusted.mockReturnValueOnce(false);
    expect(() => service.invokeWindowsNativeScreenShare(event, validArgs, sidecarInvoke)).toThrow(/untrusted/);
    focused.mockReturnValueOnce(false);
    expect(() => service.invokeWindowsNativeScreenShare(event, validArgs, sidecarInvoke)).toThrow(/focused/);
    gesture.mockReturnValueOnce(false);
    expect(() => service.invokeWindowsNativeScreenShare(event, validArgs, sidecarInvoke)).toThrow(/focused/);
    expect(() => service.invokeWindowsNativeScreenShare(event, {
      sessionId: "room-1",
      config: { source: { kind: "windows_display", monitor: "1", device_name_hash: "2" }, audio_source_id: null },
    }, sidecarInvoke)).toThrow(/specify native Windows capture sources/);
    expect(() => service.invokeWindowsNativeScreenShare(event, {
      sessionId: "room-1",
      config: { source: null, audio_source_id: "wasapi-1-1" },
    }, sidecarInvoke)).toThrow(/specify native Windows capture sources/);

    // Valid call delegates to windowsPicker.invokeStart.
    await expect(service.invokeWindowsNativeScreenShare(event, validArgs, sidecarInvoke)).resolves.toBe("started");
    expect(windowsPicker.invokeStart).toHaveBeenCalledOnce();

    // blurOnly preserves open Windows picker; hard revoke cancels it.
    pickerOpen = true;
    service.revoke(9, true);
    expect(windowsPicker.cancelActive).not.toHaveBeenCalled();
    service.revoke(9, false);
    expect(windowsPicker.cancelActive).toHaveBeenCalledTimes(1);

    // Core commands sync active share tracking & external cancellation.
    service.prepareNativeScreenShareArgs(event, "stop_room_voice_screen_share", { sessionId: "room-1" }, "win32");
    expect(windowsPicker.noteShareStopped).toHaveBeenCalledExactlyOnceWith("room-1");
    service.prepareNativeScreenShareArgs(event, "leave_call", { sessionId: "room-1" }, "win32");
    expect(windowsPicker.clearActiveShares).toHaveBeenCalledOnce();
    expect(windowsPicker.cancelActive).toHaveBeenCalledTimes(2);
  });
});
