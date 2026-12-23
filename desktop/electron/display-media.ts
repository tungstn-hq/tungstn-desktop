import {
  app,
  desktopCapturer,
  dialog,
  type BrowserWindow,
  type DesktopCapturerSource,
  ipcMain,
  screen,
  session,
  type IpcMainInvokeEvent,
  type WebFrameMain,
} from "electron";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { getWindowsSources, matchWindowsSourcePreview } from "./windows-screen-share-sources";
import type { WindowsScreenSharePickerService } from "./windows-screen-share-picker";
import { getMacosWindowIdentities } from "./macos-window-identities";
import { registerAllowedIpcHandler } from "./ipc-allowlist";
import type { CoreCommandId } from "./core-command-ids";
import { NativeScreenShareSourceCatalog, resolveMacSourceIdentity, selectionScope } from "./native-screen-share-sources";
import {
  ApplicationAudioController,
  type ApplicationAudioCaptureInfo,
  type ApplicationAudioStreamInfo,
} from "./display-application-audio";
import {
  DEFAULT_DISPLAY_MEDIA_CAPTURE_MODE,
  getDisplayMediaPickerConfig,
  shouldGrantDisplayMediaAudio,
  shouldUseSystemDisplayMediaPicker,
  supportsSourceAwareDisplayMediaPicker,
  type DisplayMediaCaptureMode,
} from "./display-media-audio-policy";

type DisplayMediaSourceKind = "screen" | "window";

interface RendererDisplayMediaSource {
  id: string;
  name: string;
  kind: DisplayMediaSourceKind;
  displayId: string | null;
  displayFrequency: number | null;
  thumbnailDataUrl: string | null;
  appIconDataUrl: string | null;
  appBundleId: string | null;
  nativeSourceReference?: string | null;
}

interface SharePicker {
  scope: string;
  rendererId: number;
  documentVersion: number;
  authorizedForDisplayPreviews: boolean;
  streamIds?: Set<string>;
  expiresAt: number;
  sources: Map<string, { source: DesktopCapturerSource; appBundleId: string | null }>;
  listing?: Promise<RendererDisplayMediaSource[]>;
  nativeAudioListing?: Promise<unknown>;
  nativeAudio?: { sessionId: string; sources: Map<string, string> };
  lastList?: { at: number; sources: RendererDisplayMediaSource[] };
}

function pickerScope(value: unknown) {
  if (value == null) return null;
  if (typeof value !== "string") return selectionScope(value);
  if (!/^[a-zA-Z0-9-]{1,128}$/.test(value)) throw new Error("Invalid screen picker attempt");
  return value;
}

interface PendingDisplayMediaSelection {
  scope: string;
  streamId?: string;
  source: DesktopCapturerSource;
  includeAudio: boolean;
  appBundleId: string | null;
  expiresAt: number;
}

interface DisplayMediaServiceOptions {
  isTrustedIpcSender: (event: IpcMainInvokeEvent) => boolean;
  isTrustedFrame: (frame: WebFrameMain | null) => boolean;
  isWaylandSession: boolean;
  getMainWindow: () => BrowserWindow | null;
  takeGesture: () => boolean;
  listNativeAudioCandidates: (sessionId: string) => Promise<unknown>;
  windowsPicker?: WindowsScreenSharePickerService;
  platform?: NodeJS.Platform;
}

function getDisplayMediaSourceKind(id: string): DisplayMediaSourceKind {
  return id.startsWith("screen:") ? "screen" : "window";
}

function normalizeDisplayFrequency(value: number): number | null {
  if (!Number.isFinite(value) || value <= 0) return null;
  return Math.round(value);
}

function getWindowIdFromDisplayMediaSourceId(id: string): number | null {
  const [kind, windowId] = id.split(":");
  if (kind !== "window" || !windowId) return null;
  const parsed = Number.parseInt(windowId, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export class DisplayMediaService {
  private readonly platform: NodeJS.Platform;
  private readonly nativeSources = new NativeScreenShareSourceCatalog();
  private picker: SharePicker | null = null;
  private portalOpen = false;
  private asking: {
    scope: string;
    rendererId: number;
    documentVersion: number;
    requirePrompt: boolean;
    promise: Promise<SharePicker>;
  } | null = null;
  private audioGrant: { scope: string; streamId: string; expiresAt: number } | null = null;
  private preparingAudio = false;
  private documentVersion = 0;
  private readonly applicationAudio = new ApplicationAudioController();
  private displayMediaCaptureMode: DisplayMediaCaptureMode =
    DEFAULT_DISPLAY_MEDIA_CAPTURE_MODE;
  private pendingDisplayMediaSelection: PendingDisplayMediaSelection | null = null;

  constructor(private readonly options: DisplayMediaServiceOptions) {
    this.platform = options.platform ?? process.platform;
  }

  registerIpc(): void {
    const handle = (
      channel: string,
      listener: Parameters<typeof ipcMain.handle>[1],
    ) => {
      registerAllowedIpcHandler((allowedChannel, allowedListener) => {
        ipcMain.handle(allowedChannel, allowedListener);
      }, channel, listener);
    };

    handle("list-display-media-sources", async (event, scope: unknown) => {
      this.assertTrustedIpcSender(event);
      const attempt = pickerScope(scope);
      const nativeScope = typeof attempt === "string" ? null : attempt;
      const scopeId = JSON.stringify(attempt);
      if (nativeScope && this.platform === "win32") {
        throw new Error("Native selected sources use the Windows trusted picker");
      }
      if (nativeScope && this.platform !== "darwin") {
        throw new Error("Native selected sources are unavailable on this platform");
      }
      const picker = await this.authorizePicker(event, scopeId, true);
      this.assertActivePicker(event, picker);
      if (picker.lastList && (this.options.isWaylandSession || Date.now() - picker.lastList.at < 1_000)) {
        return picker.lastList.sources;
      }
      if (picker.listing) return picker.listing;
      const catalog = nativeScope ? this.nativeSources.begin(event.sender.id, nativeScope) : undefined;
      const sources: SharePicker["sources"] = new Map();
      this.portalOpen = this.options.isWaylandSession;
      picker.listing = this.getDisplayMediaSources(catalog ? { rendererId: event.sender.id, catalog } : undefined, sources)
        .then(listed => {
          this.assertActivePicker(event, picker);
          picker.sources = sources;
          picker.lastList = { at: Date.now(), sources: listed };
          return listed;
        }).finally(() => {
          this.portalOpen = false;
          picker.listing = undefined;
        });
      return picker.listing;
    });
    handle("release-native-screen-share-sources", async (event, scope: unknown) => {
      this.assertTrustedIpcSender(event);
      const selected = pickerScope(scope);
      const id = JSON.stringify(selected);
      if ([this.picker, this.asking, this.pendingDisplayMediaSelection, this.audioGrant].some(grant => grant?.scope === id)) {
        this.revoke(event.sender.id);
      } else if (selected && typeof selected !== "string") {
        this.nativeSources.release(event.sender.id, selected);
      }
    });
    handle("list-native-screen-audio-candidates", async (event, rawScope: unknown) => {
      this.assertTrustedIpcSender(event);
      if (this.platform === "win32") {
        throw new Error("Native Windows audio discovery is handled inside the trusted picker");
      }
      const scope = selectionScope(rawScope);
      // macOS (SCContentSharingPicker) and Linux (XDG Desktop Portal) use OS system pickers
      // for video without Electron screen previews. Skip the redundant source-preview
      // confirmation dialog while still enforcing sender, foreground focus, user gesture,
      // valid scope, one-time scoped audio references, and keeping display preview
      // authorization disabled.
      const requirePrompt = this.platform !== "darwin" && this.platform !== "linux";
      const picker = await this.authorizePicker(event, JSON.stringify(scope), requirePrompt);
      this.assertActivePicker(event, picker);
      picker.nativeAudioListing ??= this.options.listNativeAudioCandidates(scope.sessionId)
        .then(candidates => {
          this.assertActivePicker(event, picker);
          if (!Array.isArray(candidates)) throw new Error("Invalid native audio inventory");
          const sources = new Map<string, string>();
          const listed = candidates.map(candidate => {
            if (typeof candidate?.id !== "string" || typeof candidate.available !== "boolean") {
              throw new Error("Invalid native audio source");
            }
            const reference = randomUUID();
            if (candidate.available) sources.set(reference, candidate.id);
            return { ...candidate, id: reference };
          });
          picker.nativeAudio = { sessionId: scope.sessionId, sources };
          return listed;
        })
        .catch(() => {
          picker.nativeAudio = undefined;
          throw new Error("Unable to list audio sources for screen sharing");
        })
        .finally(() => { picker.nativeAudioListing = undefined; });
      const candidates = await picker.nativeAudioListing;
      this.assertActivePicker(event, picker);
      return candidates;
    });
    handle("list-application-audio-streams", async (event) => {
      this.assertTrustedIpcSender(event);
      const picker = this.picker;
      if (!picker) throw new Error("Open the screen picker first");
      this.assertActivePicker(event, picker);
      const streams = await this.listApplicationAudioStreams();
      this.assertActivePicker(event, picker);
      picker.streamIds = new Set(streams.map(stream => stream.id));
      return streams;
    });
    handle("prepare-application-audio-capture", async (event, raw) => {
      this.assertTrustedIpcSender(event);
      if (
        typeof raw !== "object" ||
        raw === null ||
        typeof (raw as { streamId?: unknown }).streamId !== "string"
      ) {
        throw new Error("Invalid application audio capture request");
      }
      const grant = this.audioGrant;
      if (this.preparingAudio || !grant || grant.streamId !== (raw as { streamId: string }).streamId
          || grant.expiresAt <= Date.now() || !this.foreground()) throw new Error("Choose application audio in the screen picker");
      this.preparingAudio = true;
      try {
        const result = await this.prepareApplicationAudioCapture(grant.streamId);
        if (this.audioGrant !== grant || grant.expiresAt <= Date.now() || !this.foreground()) {
          await this.releaseApplicationAudioCapture();
          throw new Error("Application audio selection expired");
        }
        return result;
      } finally {
        if (this.audioGrant === grant) this.audioGrant = null;
        this.preparingAudio = false;
      }
    });
    handle("release-application-audio-capture", async (event) => {
      this.assertTrustedIpcSender(event);
      await this.releaseApplicationAudioCapture();
    });
    handle("restore-application-audio-default-source", async (event) => {
      this.assertTrustedIpcSender(event);
      await this.restoreApplicationAudioDefaultSource();
    });
    handle("get-display-media-capture-config", async (event) => {
      this.assertTrustedIpcSender(event);
      return this.getCaptureConfig();
    });
    handle("set-display-media-capture-mode", async (event, raw) => {
      this.assertTrustedIpcSender(event);
      this.setCaptureMode(raw);
    });
    handle("set-display-media-source-selection", async (event, raw) => {
      this.assertTrustedIpcSender(event);
      this.setSourceSelection(raw);
    });
  }

  private assertTrustedIpcSender(event: IpcMainInvokeEvent): void {
    if (!this.options.isTrustedIpcSender(event)) {
      throw new Error("Blocked IPC call from untrusted sender");
    }
  }

  invokeWindowsNativeScreenShare(
    event: IpcMainInvokeEvent,
    args: unknown,
    sidecarInvoke: (command: CoreCommandId, preparedArgs: unknown) => Promise<unknown>,
  ): Promise<unknown> {
    this.assertTrustedIpcSender(event);
    if (!this.options.windowsPicker) {
      throw new Error("Windows trusted screen-share picker is unavailable");
    }
    if (!this.foreground()) {
      throw new Error("Open screen sharing in the focused window");
    }
    if (!this.options.takeGesture()) {
      throw new Error("Start screen sharing from the focused window");
    }
    if (typeof args !== "object" || args === null || Array.isArray(args)) {
      throw new Error("Invalid screen-share request");
    }
    const request = args as { sessionId?: unknown; config?: unknown };
    if (typeof request.sessionId !== "string" || request.sessionId.length === 0) {
      throw new Error("Invalid screen-share session");
    }
    if (typeof request.config !== "object" || request.config === null || Array.isArray(request.config)) {
      throw new Error("Invalid screen-share configuration");
    }
    const config = request.config as { source?: unknown; audio_source_id?: unknown };
    if (config.source != null || config.audio_source_id != null) {
      throw new Error("Renderer may not specify native Windows capture sources directly");
    }
    return this.options.windowsPicker.invokeStart(
      event,
      args,
      sidecarInvoke,
      () => this.documentVersion,
    );
  }

  prepareNativeScreenShareArgs(event: IpcMainInvokeEvent, command: CoreCommandId, args: unknown, platform = this.platform): unknown {
    this.assertTrustedIpcSender(event);
    if (command === "stop_room_voice_screen_share") {
      const sessionId = typeof (args as { sessionId?: unknown } | null)?.sessionId === "string"
        ? (args as { sessionId: string }).sessionId
        : null;
      if (sessionId) {
        this.options.windowsPicker?.noteShareStopped(sessionId);
      }
    }
    if (command === "leave_call" || command === "join_room_voice" || command === "logout") {
      this.revoke(event.sender.id);
      this.options.windowsPicker?.clearActiveShares();
    }
    if (command !== "start_room_voice_screen_share") return args;
    const request = args as { sessionId?: unknown; config?: { source?: unknown; audio_source_id?: unknown } } | null;
    const audioReference = request?.config?.audio_source_id;
    const source = request?.config?.source;
    const usesSystemVideoPicker =
      (platform !== "darwin" && platform !== "win32")
      || (platform === "darwin" && source == null);
    if (audioReference == null && usesSystemVideoPicker) {
      if (!this.foreground()) {
        throw new Error("Open screen sharing in the focused window");
      }
      // The OS system picker (Linux portal or macOS SCContentSharingPicker) authorizes
      // the video selection itself. Starting it still consumes any accompanying picker,
      // including its unused audio references.
      this.revoke(event.sender.id);
      return this.nativeSources.prepareCoreArgs(event.sender.id, command, args, platform);
    }
    const picker = this.picker;
    if (!picker) throw new Error("Select a source from the focused share window");
    this.assertActivePicker(event, picker);
    if (audioReference != null) {
      const audio = picker.nativeAudio;
      const source = typeof audioReference === "string" ? audio?.sources.get(audioReference) : undefined;
      if (!audio || audio.sessionId !== request?.sessionId || !source || picker.nativeAudioListing) {
        throw new Error("Choose an audio source from the current picker");
      }
      args = { ...request, config: { ...request.config, audio_source_id: source } };
    }
    if (!this.options.takeGesture()) throw new Error("Start screen sharing from the focused picker");
    this.picker = null;
    return this.nativeSources.prepareCoreArgs(event.sender.id, command, args, platform);
  }

  private foreground(): boolean {
    const win = this.options.getMainWindow();
    return !!win && !win.isDestroyed() && win.isVisible() && win.isFocused() && !win.isMinimized();
  }

  revoke(rendererId: number, blurOnly = false): void {
    // PipeWire hands focus to its own source chooser while enumeration runs.
    // On Windows, Alt-Tabbing out while the isolated picker is open pauses polling
    // instead of tearing down the picker.
    if (blurOnly && (this.portalOpen || this.asking || this.options.windowsPicker?.isOpen())) return;
    if (!blurOnly) {
      this.options.windowsPicker?.cancelActive();
    }
    this.asking = null;
    this.audioGrant = null;
    this.picker = null;
    this.pendingDisplayMediaSelection = null;
    this.nativeSources.release(rendererId);
  }

  documentChanged(): void { this.documentVersion++; }

  private assertActivePicker(event: IpcMainInvokeEvent, picker: SharePicker): void {
    this.assertTrustedIpcSender(event);
    if (picker !== this.picker || picker.rendererId !== event.sender.id || picker.documentVersion !== this.documentVersion
        || picker.expiresAt <= Date.now() || !this.foreground()) {
      throw new Error("Screen picker expired");
    }
  }

  private async authorizePicker(
    event: IpcMainInvokeEvent,
    scope: string,
    requirePrompt = true,
  ): Promise<SharePicker> {
    const win = this.options.getMainWindow();
    if (!win || !this.foreground()) throw new Error("Open screen sharing in the focused window");
    if (
      this.picker?.scope === scope
      && this.picker.rendererId === event.sender.id
      && this.picker.documentVersion === this.documentVersion
      && this.picker.expiresAt > Date.now()
      && (!requirePrompt || this.picker.authorizedForDisplayPreviews)
    ) {
      return this.picker;
    }
    if (this.asking) {
      if (
        this.asking.scope === scope
        && this.asking.rendererId === event.sender.id
        && this.asking.documentVersion === this.documentVersion
        && (!requirePrompt || this.asking.requirePrompt)
      ) {
        return this.asking.promise;
      }
      throw new Error("Open or refresh the screen picker to list previews");
    }
    if (!this.options.takeGesture()) {
      throw new Error("Open or refresh the screen picker to list previews");
    }
    this.revoke(event.sender.id);
    const version = this.documentVersion;
    if (!requirePrompt) {
      this.picker = {
        scope,
        rendererId: event.sender.id,
        documentVersion: version,
        authorizedForDisplayPreviews: false,
        expiresAt: Date.now() + 60_000,
        sources: new Map(),
      };
      return this.picker;
    }
    const prompt: NonNullable<DisplayMediaService["asking"]> = {
      scope,
      rendererId: event.sender.id,
      documentVersion: version,
      requirePrompt: true,
      promise: Promise.resolve(null as unknown as SharePicker),
    };
    prompt.promise = (async () => {
      try {
        const { response } = await dialog.showMessageBox(win, {
          type: "question",
          message: "Show sources for screen sharing?",
          detail: "For the next minute, Tungstn can show screen and window previews and list applications and audio outputs available to share.",
          buttons: ["Cancel", "Show sources"],
          defaultId: 0,
          cancelId: 0,
        });
        if (
          response !== 1
          || this.asking !== prompt
          || version !== this.documentVersion
          || !this.foreground()
          || !this.options.isTrustedIpcSender(event)
        ) {
          throw new Error("Screen sharing sources were not authorized");
        }
        this.picker = {
          scope,
          rendererId: event.sender.id,
          documentVersion: version,
          authorizedForDisplayPreviews: true,
          expiresAt: Date.now() + 60_000,
          sources: new Map(),
        };
        return this.picker;
      } finally {
        if (this.asking === prompt) this.asking = null;
      }
    })();
    this.asking = prompt;
    return prompt.promise;
  }

  private async getDisplayMediaSources(native: {
    rendererId: number;
    catalog: ReturnType<NativeScreenShareSourceCatalog["begin"]>;
  } | undefined, captureSources: SharePicker["sources"]): Promise<RendererDisplayMediaSource[]> {
    if (native && this.platform === "win32") {
      const worker = app.isPackaged ? path.join(process.resourcesPath, "tungstn-video-worker.exe")
        : path.join(__dirname, "../../target/debug/tungstn-video-worker.exe");
      const [sources, previews] = await Promise.all([
        getWindowsSources(worker),
        desktopCapturer.getSources({
          types: ["screen", "window"],
          thumbnailSize: { width: 480, height: 270 },
          fetchWindowIcons: true,
        }).catch(() => []),
      ]);
      const primaryDisplayId = screen.getPrimaryDisplay().id;
      const displays = screen.getAllDisplays().map((display) => ({
        id: String(display.id),
        label: typeof display.label === "string" ? display.label : "",
        isPrimary: display.id === primaryDisplayId,
        bounds: screen.dipToScreenRect(null, display.bounds),
        scaleFactor: display.scaleFactor,
        frequency: normalizeDisplayFrequency(display.displayFrequency),
      }));
      const references = this.nativeSources.replace(native.rendererId, native.catalog, sources.map((entry) => entry.source));
      return sources.map((entry, index) => {
        const { name, source } = entry;
        const preview = matchWindowsSourcePreview(entry, previews, displays);
        const nativeSourceReference = references[index] ?? null;
        return { id: `native:${nativeSourceReference}`, name: preview?.name ?? name,
          kind: source.kind === "windows_display" ? "screen" : "window",
          displayId: preview?.display_id || null,
          displayFrequency: displays.find((display) => display.id === preview?.display_id)?.frequency ?? null,
          thumbnailDataUrl: preview && !preview.thumbnail.isEmpty() ? preview.thumbnail.toDataURL() : null,
          appIconDataUrl: preview?.appIcon && !preview.appIcon.isEmpty() ? preview.appIcon.toDataURL() : null,
          appBundleId: null, nativeSourceReference };
      });
    }
    const [sources, windowBundleIds] = await Promise.all([
      desktopCapturer.getSources({
        types: ["screen", "window"],
        thumbnailSize: { width: 320, height: 180 },
        fetchWindowIcons: true,
      }),
      getMacosWindowIdentities(),
    ]);
    const displayFrequencies = new Map(
      screen
        .getAllDisplays()
        .map((display) => [
          String(display.id),
          normalizeDisplayFrequency(display.displayFrequency),
        ]),
    );

    const identities = sources.map((source) => windowBundleIds.get(getWindowIdFromDisplayMediaSourceId(source.id) ?? -1));
    const references = native ? this.nativeSources.replace(native.rendererId, native.catalog,
      sources.map((source, index) => resolveMacSourceIdentity(source.id, source.display_id, identities[index]?.processId))) : [];
    return sources.map((source, index) => {
      const identity = identities[index];
      if (!native) captureSources.set(source.id, { source, appBundleId: identity?.bundleId ?? null });
      const nativeSourceReference = references[index] ?? null;
      return {
      id: source.id,
      name: source.name,
      kind: getDisplayMediaSourceKind(source.id),
      displayId: source.display_id || null,
      displayFrequency: source.display_id
        ? displayFrequencies.get(source.display_id) ?? null
        : null,
      thumbnailDataUrl: source.thumbnail.isEmpty()
        ? null
        : source.thumbnail.toDataURL(),
      appIconDataUrl: source.appIcon?.isEmpty()
        ? null
        : source.appIcon?.toDataURL() ?? null,
      appBundleId: identity?.bundleId ?? null,
      ...(native ? { nativeSourceReference } : {}),
      };
    });
  }

  listApplicationAudioStreams(): Promise<ApplicationAudioStreamInfo[]> {
    return this.applicationAudio.listApplicationAudioStreams();
  }

  prepareApplicationAudioCapture(
    streamId: string,
  ): Promise<ApplicationAudioCaptureInfo> {
    return this.applicationAudio.prepareApplicationAudioCapture(streamId);
  }

  releaseApplicationAudioCapture(): Promise<void> {
    return this.applicationAudio.releaseApplicationAudioCapture();
  }

  restoreApplicationAudioDefaultSource(): Promise<void> {
    return this.applicationAudio.restoreApplicationAudioDefaultSource();
  }

  getCaptureConfig(): {
    captureMode: DisplayMediaCaptureMode;
    supportsNativeSystemPicker: boolean;
    useCustomSourcePicker: boolean;
    usesTrustedNativePickerWindow: boolean;
  } {
    return {
      captureMode: this.displayMediaCaptureMode,
      ...getDisplayMediaPickerConfig(
        this.displayMediaCaptureMode,
        this.platform,
      ),
      usesTrustedNativePickerWindow:
        this.platform === "win32" && Boolean(this.options.windowsPicker),
    };
  }

  setCaptureMode(raw: unknown): void {
    if (raw !== "custom" && raw !== "native") {
      throw new Error("Invalid display media capture mode");
    }
    if (!supportsSourceAwareDisplayMediaPicker(this.platform)) return;
    this.displayMediaCaptureMode = raw;
    this.pendingDisplayMediaSelection = null;
    this.registerDisplayMediaRequestHandler();
  }

  setSourceSelection(raw: unknown): void {
    if (
      typeof raw !== "object" ||
      raw === null ||
      typeof (raw as { sourceId?: unknown }).sourceId !== "string" ||
      typeof (raw as { includeAudio?: unknown }).includeAudio !== "boolean"
    ) {
      throw new Error("Invalid display media source selection");
    }
    const picker = this.picker;
    const selected = picker?.sources.get((raw as { sourceId: string }).sourceId);
    const { pickerAttemptId, applicationAudioStreamId: streamId } = raw as { pickerAttemptId?: string; applicationAudioStreamId?: string };
    if (!selected || !picker || picker.scope !== JSON.stringify(pickerAttemptId ?? null)
        || (streamId !== undefined && !picker.streamIds?.has(streamId))
        || picker.expiresAt <= Date.now() || !this.foreground() || !this.options.takeGesture()) {
      throw new Error("Choose a screen or window from the focused picker");
    }
    this.picker = null;
    this.pendingDisplayMediaSelection = {
      ...selected, scope: picker.scope, streamId,
      includeAudio: (raw as { includeAudio: boolean }).includeAudio,
      expiresAt: Date.now() + 15_000,
    };
  }

  registerDisplayMediaRequestHandler(): void {
    session.defaultSession.setDisplayMediaRequestHandler(
      (request, callback) => {
        if (!this.options.isTrustedFrame(request.frame) || !this.foreground()) {
          callback({});
          return;
        }
        const selection = this.consumePendingDisplayMediaSelection();
        if (!selection) { callback({}); return; }
        const audioRequested = shouldGrantDisplayMediaAudio({
          audioRequested: request.audioRequested,
          selectionIncludesAudio: selection.includeAudio,
        });
        const selectedSourceKind = getDisplayMediaSourceKind(selection.source.id);
        const selectedWindowWithoutAppAudio =
          this.platform === "darwin" &&
          selectedSourceKind === "window" &&
          !selection?.appBundleId;
        const audio =
          audioRequested && !selectedWindowWithoutAppAudio
            ? "loopback"
            : undefined;
        const selectedAppAudio =
          audioRequested &&
          selectedSourceKind === "window" &&
          selection?.appBundleId
            ? { id: `applicationLoopback:${selection.appBundleId}`, name: "Application audio" }
            : undefined;

        if (selection.streamId) {
          this.audioGrant = { streamId: selection.streamId, scope: selection.scope, expiresAt: selection.expiresAt };
        }
        callback(buildDisplayMediaResponse(selection.source, audio, selectedAppAudio) as Parameters<typeof callback>[0]);
      },
      {
        useSystemPicker: shouldUseSystemDisplayMediaPicker(
          this.displayMediaCaptureMode,
          supportsSourceAwareDisplayMediaPicker(this.platform),
        ),
      },
    );
  }

  private consumePendingDisplayMediaSelection(): PendingDisplayMediaSelection | null {
    const selection = this.pendingDisplayMediaSelection;
    this.pendingDisplayMediaSelection = null;
    if (!selection || selection.expiresAt < Date.now()) return null;
    return selection;
  }
}

function buildDisplayMediaResponse(
  video: unknown,
  audio: "loopback" | undefined,
  selectedAppAudio?: { id: string; name: string },
): { video: unknown; audio?: "loopback" | { id: string; name: string } } {
  if (selectedAppAudio) return { video, audio: selectedAppAudio };
  if (audio) return { video, audio };
  return { video };
}
