import type { BundledLicenseDocument, BundledLicenseEntry } from "./bundled-licenses-types";
import type { LocalDraftApi } from "./local-draft-types";
import type { CoreCommandId } from "./core-command-ids";

export interface ClipboardImageResult {
  animatedFrameOnly: boolean;
}

export interface DesktopShortcut {
  label: string;
  keys: string;
}

export interface InboxMention {
  clientId: string;
  roomId: string;
  eventId: string;
  timestamp: number;
  read?: boolean;
}

export interface NotificationMainContext {
  activeClientId: string | null;
  activeRoomId: string | null;
  activeThreadRootId: string | null;
  windowFocused: boolean;
}

export interface NotificationMainPolicy {
  clientId: string | null;
  desktopEnabled: boolean;
  showPreview: boolean;
  level: "all" | "mentions" | "mute";
}

export interface RendererStartupFailure {
  message: string;
  name?: string;
  source?: string;
  stack?: string;
}

export interface AvatarCropRecipe {
  positionX: number;
  positionY: number;
  zoom: number;
}

export type AvatarImageTarget =
  | { kind: "profile"; clientId: string }
  | { kind: "room"; clientId: string; roomId: string }
  | { kind: "space"; clientId: string; spaceId: string }
  | { kind: "profile-banner"; clientId: string }
  | { kind: "space-banner"; clientId: string; spaceId: string }
  | { kind: "member-card-background"; clientId: string };

export interface DisplayMediaSourceInfo {
  id: string;
  name: string;
  kind: "screen" | "window";
  displayId: string | null;
  displayFrequency: number | null;
  thumbnailDataUrl: string | null;
  appIconDataUrl: string | null;
  appBundleId: string | null;
  nativeSourceReference?: string | null;
}

export interface NativeScreenShareSelectionScope {
  sessionId: string;
  attemptId: string;
}

export interface NativeScreenAudioCandidate {
  available: boolean;
  detail: string | null;
  id: string;
  kind: "application" | "system_output";
  label: string;
  suggested: boolean;
  suggestion_reason: string | null;
  unavailable_reason: string | null;
}

export interface ApplicationAudioStreamInfo {
  id: string;
  name: string;
  applicationName: string | null;
  processId: number | null;
  binary: string | null;
  sinkInputIndex: number;
}

export interface ApplicationAudioCaptureInfo {
  sourceName: string;
  sourceDescription: string;
  useDefaultDevice: boolean;
}

export type MediaDownloadPhase =
  | "queued"
  | "connecting"
  | "downloading"
  | "verifying"
  | "saving";

export type MediaDownloadErrorCode =
  | "invalid_source"
  | "not_found"
  | "forbidden"
  | "session_invalidated"
  | "rate_limited"
  | "too_large"
  | "stalled"
  | "network"
  | "integrity_mismatch"
  | "unsupported_encryption"
  | "disk_full"
  | "cancelled"
  | "too_many_concurrent_downloads"
  | "internal"
  | "sidecar_restarted"
  | "publish_failed";

export interface MediaDownloadProgressEvent {
  downloadId: string;
  mediaKey: string;
  phase: MediaDownloadPhase;
  bytesReceived: number;
  totalBytes: number | null;
}

export interface MediaDownloadFinishedEvent {
  downloadId?: string;
  filename: string;
  mediaKey: string;
  state: "completed" | "cancelled" | "failed";
  code?: MediaDownloadErrorCode;
  message?: string;
  retryAfterMs?: number | null;
  localUrl?: string | null;
  size?: number | null;
  resumable?: boolean;
  bytesReceived?: number;
  totalBytes?: number | null;
}

export interface MediaDownloadStartOptions {
  clientId: string;
  mediaKey: string;
  filename: string;
  sourceJson?: string | null;
  url?: string | null;
  saveAs?: boolean;
  forceRedownload?: boolean;
  discardPartial?: boolean;
}

export interface MediaDownloadStartResult {
  downloadId?: string;
  state: MediaDownloadPhase | "completed" | "cancelled" | "failed";
  progress?: {
    phase: MediaDownloadPhase;
    bytesReceived: number;
    totalBytes: number | null;
  };
  alreadyDownloaded?: boolean;
  status?: MediaDownloadStatus;
  code?: MediaDownloadErrorCode;
  message?: string;
}

export interface MediaDownloadCancelResult {
  ok: boolean;
}

export interface MediaDownloadDiscardResult {
  ok: boolean;
}

export interface ResumableMediaDownloadInfo {
  mediaKey: string;
  filename: string;
  bytesReceived: number;
  totalBytes: number | null;
  updatedAtMs: number;
}

export interface ActiveMediaDownloadInfo {
  downloadId: string;
  mediaKey: string;
  filename: string;
  phase: MediaDownloadPhase;
  bytesReceived: number;
  totalBytes: number | null;
  cancelling: boolean;
}

export interface MediaDownloadStatus {
  downloaded: boolean;
  downloadedAt: number | null;
  filename: string | null;
  localUrl: string | null;
  size: number | null;
}

export interface MediaDownloadOpenResult {
  ok: boolean;
  reason?: string;
}

export interface MediaDownloadReadResult {
  bytes?: Uint8Array<ArrayBuffer>;
  mimeType?: string;
  ok: boolean;
  reason?: string;
}

export interface MediaDownloadCopyFileResult {
  ok: true;
}

export interface SoundboardAudioRequest {
  accountId: string;
  mxc: string;
  sha256?: string | null;
  roomId?: string | null;
}

export interface SoundboardAudioReadResult {
  bytes: Uint8Array<ArrayBuffer>;
  contentType: string;
  sha256: string;
}

export type RemoteAnimatedImageMimeType = "image/gif" | "image/webp";

export type RemoteAnimatedImageFailureReason =
  | "invalid_url"
  | "unsupported_scheme"
  | "blocked_host"
  | "unsupported_extension"
  | "redirect_blocked"
  | "http_status"
  | "too_large"
  | "unsupported_mime"
  | "invalid_image_header"
  | "frame_too_large"
  | "too_many_frames"
  | "total_pixel_limit"
  | "timeout"
  | "network_error"
  | "queue_full"
  | "cleared"
  | "unavailable";

export interface LoadRemoteAnimatedImageOptions {
  bypassNegativeCache?: boolean;
}

export type RemoteAnimatedImageResult =
  | { ok: true; bytes: Uint8Array; mimeType: RemoteAnimatedImageMimeType }
  | { ok: false; reason: RemoteAnimatedImageFailureReason; retryable: boolean };

export type UploadPurpose = "attachment" | "avatar" | "emoticon" | "role-icon";
export interface PickedUploadFile {
  grantId: string;
  filename: string;
  size: number;
  mimeType: string;
}

export type EmoticonUsageWire = "All" | "Emoji" | "Sticker" | "Inherit";

export type UploadEmoticonFileTarget =
  | { kind: "create-room-pack"; clientId: string; roomId: string; name: string; usage: EmoticonUsageWire }
  | { kind: "update-room-pack"; clientId: string; roomId: string; stateKey: string; name: string; usage: EmoticonUsageWire }
  | { kind: "create-room-emoticon"; clientId: string; roomId: string; stateKey: string; shortcode: string; usage: EmoticonUsageWire }
  | { kind: "update-room-emoticon"; clientId: string; roomId: string; stateKey: string; previousShortcode: string; shortcode: string; usage: EmoticonUsageWire }
  | { kind: "create-account-pack"; clientId: string; name: string; usage: EmoticonUsageWire }
  | { kind: "update-account-pack"; clientId: string; stateKey: string; name: string; usage: EmoticonUsageWire }
  | { kind: "create-account-emoticon"; clientId: string; stateKey: string; shortcode: string; usage: EmoticonUsageWire }
  | { kind: "update-account-emoticon"; clientId: string; stateKey: string; previousShortcode: string; shortcode: string; usage: EmoticonUsageWire };

export type UploadEmoticonFileOptions = UploadEmoticonFileTarget & {
  file: File;
  grantId?: string;
  mimeType: string;
  skipMetadataStripping?: boolean;
};

export interface UploadPowerLevelTagIconFileOptions {
  clientId: string;
  roomId: string;
  file: File;
  grantId?: string;
  mimeType: string;
  skipMetadataStripping?: boolean;
}

export interface PrepareAttachmentFileOptions {
  grantId?: string;
  file: File;
  mimeType: string;
  uploadId?: string;
}

export interface PreparedAttachmentPreview {
  mime_type: string;
  size: number;
  metadata_removal?: {
    removed_count: number;
    details: string;
    truncated: boolean;
    retained_count: number;
    retained_details: string;
    retained_truncated: boolean;
  } | null;
  grantId?: string;
}

export interface UploadAttachmentFileOptions {
  grantId?: string;
  clientId: string;
  roomId: string;
  file: File;
  filename: string;
  mimeType: string;
  uploadId?: string;
  threadRootId?: string;
  skipMetadataStripping?: boolean;
}

export interface UploadedAttachment {
  filename: string;
  mime_type: string;
  size: number;
  url: string | null;
  source_json: string | null;
  thread_file?: {
    destination: { clientId: string; roomId: string; scope: { kind: "thread"; root_event_id: string } };
    url: string | null;
    source_json: string | null;
  } | null;
  metadata_removal?: {
    removed_count: number;
    details: string;
    truncated: boolean;
    retained_count: number;
    retained_details: string;
    retained_truncated: boolean;
  } | null;
}

export interface SaveAvatarImageOptions {
  grantId?: string;
  file: File;
  crop: AvatarCropRecipe;
  target: AvatarImageTarget;
  skipMetadataStripping?: boolean;
}

export interface IncomingCallNotification {
  avatarUrl: string | null;
  body: string;
  callerEventId: string | null;
  clientId: string;
  roomId: string;
  title: string;
}

export type CoreCommandArgs = Record<string, unknown>;
export type CoreCommandInvoker = (args?: CoreCommandArgs) => Promise<unknown>;
export type CoreCommandApi = Record<CoreCommandId, CoreCommandInvoker>
  & Partial<Record<string, CoreCommandInvoker>>;

export interface EmergencyKitExportRequest {
  operationId: string;
  title: string;
  content: string;
}

export type EmergencyKitExportResult = { status: "completed" | "cancelled" | "failed" };

export interface SystemThemeSurfaces {
  windowBackground?: string;
  controlBackground?: string;
  underPageBackground?: string;
  separator?: string;
}

export interface ExternalThemeColorMap {
  primary?: string;
  background?: string;
  card?: string;
  sidebar?: string;
  border?: string;
  destructive?: string;
  success?: string;
  warning?: string;
}

export interface ExternalThemeFilePayload {
  version: 1;
  name?: string;
  polarity?: "dark" | "light";
  colors?: ExternalThemeColorMap;
  dark?: ExternalThemeColorMap;
  light?: ExternalThemeColorMap;
}

export type ExternalThemeFileState =
  | { status: "missing"; filePath: string }
  | { status: "invalid"; filePath: string; error: string }
  | { status: "valid"; filePath: string; theme: ExternalThemeFilePayload };

export interface ExternalThemeTemplateSeed {
  name?: string;
  polarity?: "dark" | "light";
  colors?: ExternalThemeColorMap;
}

export interface CreateExternalThemeTemplateResult {
  created: boolean;
  filePath: string;
  snapshot: SystemThemeSnapshot;
}

export type TransparentMaterialBackend =
  | "macos-vibrancy"
  | "windows-acrylic"
  | "linux-wayland-alpha"
  | "unsupported";

export interface TransparentMaterialCapabilities {
  supported: boolean;
  experimental: boolean;
  backend: TransparentMaterialBackend;
  /** True on Linux Wayland where toggling BrowserWindow `transparent` requires a restart. */
  requiresRestart: boolean;
  /** True when the currently running BrowserWindow was constructed with transparent backing. */
  windowTransparent: boolean;
}

export interface RestartAppResult {
  started: boolean;
  reason?: "active-transfers" | "dev-mode" | "unavailable";
}

export interface SystemThemeSnapshot {
  platform: "win32" | "darwin" | "linux" | "other";
  shouldUseDarkColors: boolean;
  inForcedColorsMode: boolean;
  shouldUseHighContrastColors: boolean;
  prefersReducedTransparency: boolean;
  /** Normalized "#rrggbb" or null when OS exposes no accent color. */
  accentColor: string | null;
  /** Populated on macOS only (NSColor); always null on Windows/Linux. */
  surfaces: SystemThemeSurfaces | null;
  supportsSystemColors: boolean;
  /** Local external theme.json status (Linux-only; null on other platforms or outside Electron). */
  externalTheme: ExternalThemeFileState | null;
  /** Platform capability and live window state for transparent shell material. */
  transparentMaterial: TransparentMaterialCapabilities;
}

export interface WindowThemeUpdate {
  themeSource: "system" | "light" | "dark";
  /** Must match /^#[0-9a-f]{6}$/i (opaque fallback color; main applies #00000000 when material is active). */
  backgroundColorHex: string;
  /** Opt-in outer-rim & siderail transparent material preference. Defaults to false when omitted. */
  transparentMaterial?: boolean;
}

export interface ElectronAPI {
  updates: import("./desktop-update-types").DesktopUpdateApi;
  exportEmergencyKit?(request: EmergencyKitExportRequest): Promise<EmergencyKitExportResult>;
  cancelEmergencyKitExport?(operationId: string): Promise<void>;
  acknowledgeNavigation?(requestId: string): void;
  localDrafts?: LocalDraftApi;
  flushRendererStorage?(clearAll: boolean): void;
  /** Clear main-process third-party embed storage (and optionally the OEmbed preview cache). */
  clearEmbedSession?(options?: { clearPreviewCache?: boolean }): Promise<void>;
  /** Mark the current renderer navigation ready to receive app commands and be shown. */
  rendererReady(): void;
  /** Report a fatal error encountered before the renderer became ready. */
  rendererFatal(failure: RendererStartupFailure): void;
  /** Typed tungstn-node command methods. Resolves with the result or throws. */
  coreCommands: CoreCommandApi;
  /** Receive native presentation video frames through Electron's managed bridge. */
  onNativeVideoFrame?(
    callback: (
      imported: { getVideoFrame(): VideoFrame },
      metadata: {
        deadlineFallback: boolean;
        decodeOutputMonotonicUs: number;
        decodeOutputEpochUs: number;
        decodeOutputWebrtcClockUs: number;
        electronDeliveryMeasurementUnavailable: boolean;
        electronDeliveryUs: number;
        electronImportUs: number;
        electronQueueWaitUs: number;
        electronSendMonotonicUs: number;
        frameId: string;
        formatNamespace: "corevideo" | "drm" | "cpu" | "dxgi";
        kind: "tungstn-native-video-frame";
        nativeBridgeElapsedUs: number;
        nativeReceiveMonotonicUs: number;
        preparationDurationUs: number;
        preparationPath: "cpu-frame" | "cpu-readback" | "gpu-conversion" | "cpu-upload" | "direct" | "native-pixel-transfer";
        presentationEpoch: string;
        protocolVersion: 8;
        remainingRenderLeadUs: number;
        renderLeadUs: number;
        renderDeadlineEpochUs: number;
        rotationDegrees: number;
        sourcePixelFormat: number;
        surfacePixelFormat: number;
        trackId: string;
        webrtcRenderDeadlineUs: number;
        zeroCpuReadback: boolean;
      },
    ) => Promise<void>,
  ): void;
  pickUploadFiles?(purpose: UploadPurpose, multiple: boolean): Promise<PickedUploadFile[]>;
  readPickedFileChunk(grantId: string, offset: number): Promise<Uint8Array<ArrayBuffer>>;
  discardUploadFile(grantId: string): Promise<void>;
  /** Locally strip/inspect image metadata for a staged attachment before Matrix upload. */
  prepareAttachmentFile?(options: PrepareAttachmentFileOptions): Promise<PreparedAttachmentPreview | null>;
  /** Upload a user-selected local file and return message-ready media metadata. */
  uploadAttachmentFile?(options: UploadAttachmentFileOptions): Promise<UploadedAttachment | null>;
  cancelAttachmentUpload?(uploadId: string): Promise<void>;
  /** Upload a custom emoji, sticker, or emoticon pack icon via a staged file grant. */
  uploadEmoticonFile?(options: UploadEmoticonFileOptions): Promise<void>;
  /** Upload a room role tag icon via a staged file grant and return its mxc:// URI. */
  uploadPowerLevelTagIconFile?(options: UploadPowerLevelTagIconFileOptions): Promise<string>;
  /** Process and upload a selected avatar when the enclosing settings form is saved. */
  saveAvatarImage(options: SaveAvatarImageOptions): Promise<void>;
  requestMicrophoneAccess(): Promise<{
    before: string;
    after: string;
    granted: boolean;
  }>;
  requestCameraAccess(): Promise<{
    before: string;
    after: string;
    granted: boolean;
  }>;
  listDisplayMediaSources(scope?: NativeScreenShareSelectionScope | string): Promise<DisplayMediaSourceInfo[]>;
  releaseNativeScreenShareSources(scope?: NativeScreenShareSelectionScope | string): Promise<void>;
  listApplicationAudioStreams(): Promise<ApplicationAudioStreamInfo[]>;
  listNativeScreenAudioCandidates(scope: NativeScreenShareSelectionScope): Promise<NativeScreenAudioCandidate[]>;
  prepareApplicationAudioCapture(options: {
    streamId: string;
  }): Promise<ApplicationAudioCaptureInfo>;
  restoreApplicationAudioDefaultSource(): Promise<void>;
  releaseApplicationAudioCapture(): Promise<void>;
  getDisplayMediaCaptureConfig(): Promise<{
    captureMode: "custom" | "native";
    supportsNativeSystemPicker: boolean;
    useCustomSourcePicker: boolean;
    usesTrustedNativePickerWindow?: boolean;
  }>;
  onWindowsScreenSharePickerVisible?(callback: (visible: boolean) => void): () => void;
  setDisplayMediaCaptureMode(mode: "custom" | "native"): Promise<void>;
  setDisplayMediaSourceSelection(selection: {
    sourceId: string;
    includeAudio: boolean;
    pickerAttemptId?: string;
    applicationAudioStreamId?: string;
    appBundleId?: string | null;
  }): Promise<void>;

  /**
   * Subscribe to core events from the Rust EventBus.
   * Returns an unlisten function.
   */
  onCoreEvent(callback: (event: unknown) => void): () => void;
  onAppCommand(
    callback: (command: string | { id: string; phase?: "pressed" | "released" }) => void,
  ): () => void;
  onNotificationClicked(callback: (payload: unknown) => void, onReady?: () => void): () => void;
  onNotificationDelivered(callback: (payload: unknown) => void): () => void;
  onInboxMentions(callback: (clientId: string, mentions: InboxMention[]) => void): () => void;
  updateNotificationMainPolicy(policy: NotificationMainPolicy): void;
  updateNotificationMainContext(context: NotificationMainContext): void;
  setAppBadgeCount(count: number): void;

  /** Fetch and validate a remote animated GIF/WebP through the privacy-hardened proxy. */
  loadRemoteAnimatedImage(
    url: string,
    options?: LoadRemoteAnimatedImageOptions,
  ): Promise<RemoteAnimatedImageResult>;
  /** Open a URL in the system default browser. */
  openExternal(url: string): void;
  /** List allowlisted bundled license and open-source notice metadata. */
  listBundledLicenses?(): Promise<BundledLicenseEntry[]>;
  /** Read a single allowlisted bundled license notice by its fixed ID. */
  readBundledLicense?(id: string): Promise<BundledLicenseDocument>;
  /** Start a browser-based Matrix SSO login and resolve with the Matrix login token. */
  loginWithOAuth(options: {
    attemptId: string;
    homeserverUrl: string;
    registration: boolean;
  }): Promise<{ callbackUrl: string }>;
  cancelOAuthLogin(attemptId: string): Promise<void>;
  loginWithSso(options: {
    attemptId: string;
    homeserverUrl: string;
    idpId?: string | null;
    registration?: boolean;
  }): Promise<{ loginToken: string }>;
  /** Cancel only the matching browser handoff. */
  cancelSsoLogin(attemptId: string): Promise<void>;
  /** Open macOS Input Monitoring privacy settings. */
  openInputMonitoringSettings(): Promise<void>;
  /** Ask the main process to choose a local audio file for notification playback. */
  selectAudioFile(): Promise<{ path: string; name: string } | null>;
  /** Read a validated local audio file and return it as a data URL for playback. */
  readAudioFileAsDataUrl(path: string): Promise<string | null>;
  registerEncryptedThumbnailSource(options: {
    clientId: string;
    sourceJson: string;
  }): Promise<{ token: string }>;
  startMediaDownload(options: MediaDownloadStartOptions): Promise<MediaDownloadStartResult>;
  cancelMediaDownload(options: {
    clientId: string;
    downloadId: string;
  }): Promise<MediaDownloadCancelResult>;
  listActiveMediaDownloads(options: {
    clientId: string;
  }): Promise<ActiveMediaDownloadInfo[]>;
  listResumableMediaDownloads(options: {
    clientId: string;
  }): Promise<ResumableMediaDownloadInfo[]>;
  discardResumableMediaDownload(options: {
    clientId: string;
    mediaKey: string;
  }): Promise<MediaDownloadDiscardResult>;
  getMediaDownloadStatus(
    mediaKey: string,
    legacyMediaKey?: string | null,
  ): Promise<MediaDownloadStatus>;
  openMediaDownload(mediaKey: string): Promise<MediaDownloadOpenResult>;
  readMediaDownload(mediaKey: string): Promise<MediaDownloadReadResult>;
  copyMediaDownloadImage(options: {
    clientId: string;
    mediaKey: string;
  }): Promise<ClipboardImageResult>;
  copyMediaDownloadFile(options: {
    clientId: string;
    mediaKey: string;
  }): Promise<MediaDownloadCopyFileResult>;
  startMediaDownloadDrag(options: {
    clientId: string;
    mediaKey: string;
  }): void;
  readSoundboardAudio(
    request: SoundboardAudioRequest,
  ): Promise<SoundboardAudioReadResult>;
  showMediaDownload(mediaKey: string): Promise<MediaDownloadOpenResult>;
  onMediaDownloadProgress(callback: (event: MediaDownloadProgressEvent) => void): () => void;
  onMediaDownloadFinished(callback: (event: MediaDownloadFinishedEvent) => void): () => void;
  /** Write plain text to the native system clipboard. */
  writeClipboardText(text: string): Promise<void>;
  /** Write an image (encoded bytes) to the native system clipboard. */
  writeClipboardImage(bytes: Uint8Array): Promise<ClipboardImageResult>;

  /** Window controls (frameless window). */
  getWindowShortcuts(): Promise<DesktopShortcut[]>;
  getWindowActive(): Promise<boolean>;
  onWindowActiveChanged(callback: (active: boolean) => void): () => void;
  getWindowVisible(): Promise<boolean>;
  onWindowVisibleChanged(callback: (visible: boolean) => void): () => void;
  windowMinimize(): void;
  windowMaximize(): void;
  windowClose(): void;

  /**
   * Surface an incoming 1:1 voice call: brings the window to the front and
   * shows an OS notification when the window isn't already focused.
   */
  notifyIncomingCall(payload: IncomingCallNotification): void;

  /** Query OS theme polarity, accent color, and macOS native surfaces. */
  getSystemThemeColors?(): Promise<SystemThemeSnapshot>;
  /** Sync BrowserWindow backgroundColor and nativeTheme.themeSource with the active theme. */
  setWindowTheme?(update: WindowThemeUpdate): Promise<SystemThemeSnapshot | null>;
  /** Subscribe to live OS polarity or accent-color updates from the main process. */
  onSystemThemeColorsChanged?(callback: (snapshot: SystemThemeSnapshot) => void): () => void;
  /** Re-read local external theme.json and attach/refresh its watcher. */
  reloadExternalThemeFile?(): Promise<SystemThemeSnapshot>;
  /** Create a starter external theme.json without overwriting an existing file. */
  createExternalThemeTemplate?(
    seed?: ExternalThemeTemplateSeed,
  ): Promise<CreateExternalThemeTemplateResult>;
  /** Safely flush drafts, stop sidecar, and relaunch to apply Linux transparent window backing changes. */
  restartForWindowTheme?(): Promise<RestartAppResult>;
}
