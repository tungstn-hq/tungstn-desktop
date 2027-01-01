import { registerNavigationClickIpc, resetNavigationRenderer } from "./navigation-click-ipc";
//! Electron main process for Tungstn.
//!
//! Spawns the tungstn-node Rust sidecar, relays JSON-RPC commands from
//! the renderer via ipcMain, forwards core events back to the renderer,
//! and registers the mxc:// custom protocol.

import { assertAccountMayWrite, recordHardRetirement, retryRetiredAccountCleanup } from "./retired-account-cleanup";
import { registerLocalDraftIpc } from "./local-draft-ipc";
import { DesktopUpdates } from "./desktop-updates";
import { formatSanitizedError } from "./error-log";
import { registerDesktopUpdateIpc } from "./desktop-update-ipc";
import { QuitPreparation, type QuitIntent } from "./quit-preparation";
import { app, dialog, Menu, powerMonitor, safeStorage, session, type IpcMainInvokeEvent } from "electron";
import { loadStorageKey } from "./sidecar-bootstrap";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { promisify } from "node:util";
import path from "path";
import {
  createCommandValidator,
  loadAppCommandManifest,
  normalizeAppCommandId,
  parseCommandArg,
} from "./app-command-ingress";
import { AvatarImageService } from "./avatar-image-service";
import { registerUploadFileIpc, uploadFileGrants } from "./upload-file-ipc";
import { registerAttachmentUploadIpc } from "./attachment-upload-ipc";
import { registerStagedImageUploadIpc } from "./staged-image-upload-ipc";
import { configureChromiumFlags } from "./chromium-flags";
import type { CoreCommandId } from "./core-command-ids";
import { registerCoreCommandIpc } from "./core-command-ipc";
import { DisplayMediaService } from "./display-media";
import {
  WindowsScreenSharePickerService,
  type PickerCapabilitiesLike,
} from "./windows-screen-share-picker";
import { imagePreparationEnvironment } from "./image-preparation-runtime";
import { createLinuxSidecarAudioEnvironment } from "./linux-audio-env";
import { ensureLinuxPortalAppInfo } from "./linux-portal";
import { assessLinuxSecureStorage } from "./linux-password-store-policy";
import { MediaDownloadService } from "./media-downloads";
import { MediaPlaybackProtocolService } from "./media-playback-protocol";
import { registerSoundboardAudioIpc } from "./soundboard-audio-ipc";
import { registerAppProtocol } from "./app-protocol";
import { registerAppMediaPermissions } from "./media-permissions";
import { NotificationMainService } from "./notifications";
import { NotificationFileService, pruneOrphanedNotificationSounds } from "./notification-files";
import {
  createAppSenderValidator,
  disableSessionBackgroundNetworking,
  isTrustedAppFrame,
} from "./security";
import { createSidecarRuntime } from "./sidecar-runtime";
import { SidecarService } from "./sidecar-service";
import { SidecarShutdownDialogs } from "./sidecar-shutdown-dialogs";
import { describeNativeProfileFailure } from "./sidecar-startup";
import { initializeNativeI18n } from "./native-i18n";
import { BrowserOAuthService } from "./oauth";
import { QrLoginService } from "./qr-login";
import { BrowserSsoService, SSO_REDIRECT_MIME_TYPE } from "./sso";
import { ThumbnailCacheService } from "./thumbnail-cache";
import { TrayService } from "./tray";
import { VideoPresentationRuntime } from "./video-presentation-runtime";
import { registerWindowControlIpc } from "./window-controls";
import { WindowInteraction } from "./window-interaction";
import { MainWindowService } from "./window";
import {
  registerGlobalWebContentsNavigationLock,
  registerSessionNavigationLock,
} from "./window-navigation";
import {
  clearThirdPartySessionData,
  configureSessionPrivacyUserAgent,
  registerEmbedNetworkPolicy,
} from "./embed-policy";
import { registerEmbedSessionIpc } from "./embed-session-ipc";
import { UrlPreviewService } from "./url-preview-service";
import { registerPrivilegedProtocolSchemes } from "./protocols";
import { registerRemoteAnimationIpc } from "./remote-animation-ipc";
import { registerPlatformIpc } from "./platform-ipc";
import { registerEmergencyKitIpc } from "./emergency-kit";
import { registerRendererStartupIpc } from "./renderer-startup-ipc";
import { SystemThemeService } from "./system-theme-ipc";
import { resolveRelaunchOptions } from "./transparent-material-policy";

if (process.platform !== "win32") process.umask(0o077);

const isDev = !app.isPackaged;
const appDocumentPolicy = { isDev };
const isTrustedIpcSender = createAppSenderValidator(() => windowService.getMainWindow(), appDocumentPolicy);
const desktopRoot = isDev ? path.join(__dirname, "..") : "";
const linuxPortalAppId = "chat.tungstn";
const linuxPortalDesktopFileName = `${linuxPortalAppId}.desktop`;
const linuxAudioInstanceId = randomBytes(16).toString("hex");
const appCommandManifest = loadAppCommandManifest();
const isManifestCommandId = createCommandValidator(appCommandManifest);
const appDisplayName = "Tungstn";
const isForcedX11 =
  app.commandLine.getSwitchValue("ozone-platform").toLowerCase() === "x11";
const isWaylandSession =
  process.platform === "linux"
  && (process.env.XDG_SESSION_TYPE?.toLowerCase() === "wayland"
    || Boolean(process.env.WAYLAND_DISPLAY));
const isNativeWaylandSession = isWaylandSession && !isForcedX11;

app.on("session-created", (createdSession) => {
  disableSessionBackgroundNetworking(createdSession);
});
app.on("web-contents-created", (_event, contents) => {
  registerGlobalWebContentsNavigationLock(
    contents,
    appDocumentPolicy,
    () => windowService.getMainWindow(),
  );
});
app.setName(appDisplayName);
configureChromiumFlags();

let signingInClosed = false;
let systemExit = false;
let powerGeneration = 0;
let userRequestGeneration = 0;
let recoveredCore = false;
let requestDraftFlush: ReturnType<typeof registerLocalDraftIpc> | null = null;
let remoteAnimationIpc: ReturnType<typeof registerRemoteAnimationIpc> | null = null;
let finishRendererStorageCleanup: () => Promise<void> = async () => {};
let finishEmbedSessionCleanup: () => Promise<void> = async () => {};
let rendererCanReceiveAppCommands = false;
const interaction = new WindowInteraction();
const windowsScreenSharePicker = process.platform === "win32"
  ? new WindowsScreenSharePickerService({
      dirname: __dirname,
      isDev,
      getMainWindow: () => windowService.getMainWindow(),
      isTrustedIpcSender,
      getInitialWindowAppearance: () => systemThemeService.getInitialWindowAppearance(),
      getThemeSnapshot: () => systemThemeService.getSnapshot(),
      getCapabilities: async () => (
        await sidecarService.invoke("get_native_screen_share_capabilities", {})
      ) as PickerCapabilitiesLike,
      listNativeAudioCandidates: (sessionId) =>
        sidecarService.invoke("get_native_screen_audio_candidates", { sessionId }),
    })
  : undefined;
const displayMedia = new DisplayMediaService({
  getMainWindow: () => windowService.getMainWindow(),
  listNativeAudioCandidates: (sessionId) => sidecarService.invoke("get_native_screen_audio_candidates", { sessionId }),
  takeGesture: () => interaction.takeGesture(),
  isTrustedIpcSender,
  isTrustedFrame: (frame) => isTrustedAppFrame(frame, windowService.getMainWindow(), appDocumentPolicy),
  isWaylandSession,
  windowsPicker: windowsScreenSharePicker,
});
const windowService: MainWindowService = new MainWindowService({
  dirname: __dirname,
  getInitialWindowAppearance: () => systemThemeService.getInitialWindowAppearance(),
  isDev,
  isQuitting: () => preparation.mayCloseWindow,
  onWindowCreated: (window) => {
    const rendererId = window.webContents.id;
    interaction.attach(window, blurOnly => displayMedia.revoke(rendererId, blurOnly));
    qrLoginService.attachWindow(window);
    window.on("query-session-end", () => { systemExit = true; });
    window.on("session-end", () => { systemExit = true; });
  },
  onDidStartLoading: () => {
    powerGeneration++;
    displayMedia.documentChanged();
    resetNavigationRenderer();
    rendererCanReceiveAppCommands = false;
  },
  onRendererReady: () => {
    rendererCanReceiveAppCommands = true;
    flushQueuedAppCommands();
    desktopUpdates.start();
  },
});

registerPrivilegedProtocolSchemes();

type AppCommandPhase = "pressed" | "released";
type QueuedAppCommand = { id: string; phase: AppCommandPhase };
const queuedAppCommands: QueuedAppCommand[] = [];

function assertAccountWrite(clientId: unknown) {
  if (!coreKeyDirectory || !profileOwned) throw new Error("Core storage is unavailable");
  assertAccountMayWrite(path.dirname(coreKeyDirectory), app.getPath("userData"), clientId);
}

async function reconcileAccounts(clientId?: string) {
  if (!coreKeyDirectory || !profileOwned) throw new Error("Core storage is unavailable");
  await retryRetiredAccountCleanup(path.dirname(coreKeyDirectory), app.getPath("userData"), { clientId, includeLegacy: true, clearRuntime: clearLocalAccountRuntime });
}

let notificationReady: Promise<void> = Promise.resolve();
async function clearLocalAccountRuntime(clientId: string, clearSharedLedger: boolean): Promise<void> {
  const clearNotifications = async () => {
    await notificationReady;
    notificationService.forgetMentions(clientId);
    await notificationService.flush();
  };
  const cleanup = await Promise.allSettled([
    clearSharedLedger ? clearNotifications() : undefined,
    thumbnailCache.invalidateForClient(clientId),
    Promise.resolve().then(() => mediaPlayback.invalidateForClient(clientId)),
    mediaDownloads.forgetAccount(clientId),
    coreKeyDirectory ? pruneOrphanedNotificationSounds(app.getPath("userData"), path.dirname(coreKeyDirectory)) : undefined,
    Promise.resolve().then(() => requestDraftFlush?.clearAccount(clientId)),
    Promise.resolve().then(() => urlPreviewService.clear()),
    Promise.resolve().then(() => remoteAnimationIpc?.clear()),
    clearThirdPartySessionData(session.defaultSession, appDocumentPolicy),
  ]);
  if (cleanup.some(item => item.status === "rejected")) throw new Error("Local account cleanup incomplete");
}

function handleCoreEvent(payload: unknown): void {
  const event = payload as {
    domain?: string;
    payload?: {
      client_id?: unknown;
      soft_logout?: unknown;
      retirement?: unknown;
      message?: unknown;
      session_id?: unknown;
      runtime?: unknown;
    };
  } | null;
  if (
    event?.domain === "MediaDownloadProgress"
    || event?.domain === "MediaDownloadFinished"
  ) {
    mediaDownloads.handleSidecarEvent(event);
    return;
  }
  if (
    event?.domain === "VoipScreenShareRuntimeChanged"
    && event.payload?.runtime == null
    && typeof event.payload?.session_id === "string"
  ) {
    windowsScreenSharePicker?.noteShareStopped(event.payload.session_id);
  } else if (
    event?.domain === "VoipSessionEnded"
    && typeof event.payload?.session_id === "string"
  ) {
    windowsScreenSharePicker?.noteSessionEnded(event.payload.session_id);
  }
  if (event?.domain === "SessionInvalidated" && event.payload?.soft_logout === false && typeof event.payload.client_id === "string") {
    if (event.payload.retirement && coreKeyDirectory && !recordHardRetirement(
      path.dirname(coreKeyDirectory), app.getPath("userData"), event.payload.client_id, event.payload.retirement,
    )) return;
    void reconcileAccounts(event.payload.client_id).catch(() => console.error("[storage] Revoked account cleanup incomplete"));
    payload = { domain: event.domain, payload: { client_id: event.payload.client_id, soft_logout: false, message: event.payload.message } };
  }
  const mainWindow = windowService.getMainWindow();
  if (
    rendererCanReceiveAppCommands
    && mainWindow
    && !mainWindow.isDestroyed()
    && !mainWindow.webContents.isDestroyed()
    && !mainWindow.webContents.isCrashed()
  ) {
    mainWindow.webContents.send("core-event", payload);
  }
  notificationService.handleCoreEvent(payload);
}

function flushQueuedAppCommands(): void {
  const mainWindow = windowService.getMainWindow();
  if (!mainWindow || !rendererCanReceiveAppCommands) return;
  while (queuedAppCommands.length > 0) {
    const command = queuedAppCommands.shift();
    if (!command) continue;
    mainWindow.webContents.send("app-command", command);
  }
}

function queueAppCommand(
  commandId: string,
  phase: AppCommandPhase = "pressed",
): void {
  // This channel is reserved for process-level ingress such as --command and
  // second-instance activation. Sidecar commands arrive through core events.
  const normalizedCommandId = normalizeAppCommandId(
    commandId,
    appCommandManifest,
  );
  if (!normalizedCommandId || !isManifestCommandId(normalizedCommandId)) {
    console.warn(`[app-command] Ignoring unknown command id: ${commandId}`);
    return;
  }

  queuedAppCommands.push({ id: normalizedCommandId, phase });
  flushQueuedAppCommands();
}

const videoPresentation = new VideoPresentationRuntime({
  dirname: __dirname,
  getMainWindow: () => windowService.getMainWindow(),
  isDev,
  isRendererReady: () => rendererCanReceiveAppCommands,
  isWindowVisible: () => windowService.isMainWindowVisible(),
  resourcesPath: process.resourcesPath,
});
const sidecarRuntime = createSidecarRuntime({
  dirname: __dirname,
  isDev,
  resourcesPath: process.resourcesPath,
});

const shutdownDialogs = new SidecarShutdownDialogs(() => windowService.getMainWindow());
let coreKeyDirectory: string | undefined;
let profileOwned = false;
let nativeGeneration = 0;
let startupCompleted = false;
let startupAborted = false;

// Only the sidecar that acquired the native profile's lifetime lock can reply.
// Electron's single-instance lock is scoped to its own userData directory.
async function openAccountStorage(options: { allowRetry?: boolean } = {}): Promise<boolean> {
  let retrying = true;
  while (retrying) {
    retrying = false;
    if (startupAborted) return false;
    const generation = nativeGeneration;
    try {
      await sidecarService.invoke("is_logged_in", {});
      if (generation !== nativeGeneration) return false;
      notificationReady = notificationService.loadDeliveredNotificationLedger();
      if (!coreKeyDirectory) throw new Error("Core storage is unavailable");
      await retryRetiredAccountCleanup(path.dirname(coreKeyDirectory), app.getPath("userData"), { includeLegacy: true, clearRuntime: clearLocalAccountRuntime });
      if (generation !== nativeGeneration) return false;
      profileOwned = true;
      return true;
    } catch (error) {
      if (startupAborted) return false;
      const failure = await sidecarService.waitForStartupFailure();
      const description = describeNativeProfileFailure(failure);
      const diagnostics = [
        `reason=${description.logReason}`,
        ...(failure?.exitCode !== null && failure?.exitCode !== undefined ? [`exitCode=${failure.exitCode}`] : []),
        ...(failure?.signal ? [`signal=${failure.signal}`] : []),
        ...(failure?.report?.sqlite_code !== undefined ? [`sqliteCode=${failure.report.sqlite_code}`] : []),
      ];
      console.error(`[storage-startup] Failed to open native account profile (${diagnostics.join("; ")})`);
      if (!failure && error instanceof Error) {
        console.error(`[storage-startup] ${error.message}`);
      }
      if (options.allowRetry && description.retryable) {
        const { response } = await dialog.showMessageBox({
          type: "error",
          title: description.title,
          message: description.message,
          detail: description.detail,
          buttons: ["Retry", "Quit"],
          defaultId: 0,
          cancelId: 1,
          noLink: true,
        });
        if (response === 0 && !startupAborted) {
          sidecarService.start();
          retrying = true;
          continue;
        }
      } else {
        dialog.showErrorBox(
          description.title,
          `${description.message}\n\n${description.detail}`,
        );
      }
      startupAborted = true;
      app.quit();
      return false;
    }
  }
  return false;
}
const sidecarService = new SidecarService({
  onPidChanged: (pid) => videoPresentation.setSidecarPid(pid),
  getBootstrapFrame: () => {
    try {
      if (!coreKeyDirectory) throw new Error("Core storage is unavailable");
      return videoPresentation.bootstrapFrame(loadStorageKey(coreKeyDirectory, safeStorage));
    } catch {
      refuseInsecureCredentialStorage("cannot open protected key", "platform-native",
        "Unlock the system credential store and check that the Tungstn profile is writable, then restart.");
      return null;
    }
  },
  getEnvironment: () => ({
    ...videoPresentation.sidecarEnvironment(),
    ...imagePreparationEnvironment(isDev, app.getPath("userData")),
    ...createLinuxSidecarAudioEnvironment({
      platform: process.platform,
      hostPid: process.pid,
      instanceId: linuxAudioInstanceId,
      existingPulsePropOverride: process.env.PULSE_PROP_OVERRIDE,
    }),
    TUNGSTN_DESKTOP_ACCOUNT_STORAGE: path.join(app.getPath("userData"), "account-storage"),
    TUNGSTN_DOWNLOAD_STAGING_DIR: path.join(app.getPath("userData"), "download-staging"),
  }),
  getSidecarPath: sidecarRuntime.getSidecarPath,
  getWatchPath: sidecarRuntime.getWatchPath,
  isDev,
  onCoreEvent: handleCoreEvent,
  onStopping: () => {
    profileOwned = false;
    nativeGeneration++;
    mediaDownloads.handleSidecarStopped();
    windowsScreenSharePicker?.cancelActive();
    windowsScreenSharePicker?.clearActiveShares();
    qrLoginService.shutdown();
  },
  onStopDelay: (reason, signal) => shutdownDialogs.waitOrForce(reason, signal),
  onStopped: async (result) => {
    await qrLoginService.settle();
    if (startupCompleted) await shutdownDialogs.review(result);
  },
  onRestart: () => {
    qrLoginService.resumeAfterRestart();
    void openAccountStorage().then(ready => { if (ready) windowService.getMainWindow()?.webContents.reload(); });
  },
  ...(isDev && process.platform === "win32"
    ? {
        cleanupSidecarPath: sidecarRuntime.cleanupSidecarPath,
      }
    : {}),
});

const urlPreviewService = new UrlPreviewService({
  invokeSidecar: (url) => sidecarService.invoke("fetch_url_preview", { url }),
});

function sidecarInvoke(
  command: CoreCommandId,
  args: unknown,
): Promise<unknown> {
  if (command === "fetch_url_preview") {
    return urlPreviewService.fetch(args);
  }
  if (command === "record_native_shortcut" || command === "record_global_mouse_shortcut") {
    return interaction.record(() => sidecarService.invoke(command, args), () => sidecarService.invoke("reload_global_shortcuts", {}));
  }
  if (command === "login_password" || command === "login_sso_token" || command === "complete_oauth_login") {
    return sidecarService.invoke(command, args).then(async result => {
      // Adoption can upgrade an old logout marker whose owner was previously unknown.
      await reconcileAccounts();
      return result;
    });
  }
  return sidecarService.invoke(command, args);
}

const avatarImages = new AvatarImageService({
  dirname: __dirname,
  isDev,
  isTrustedIpcSender,
  sidecarInvoke: (command, args) => sidecarService.invoke(command, args),
});
const notificationService = new NotificationMainService({
  getMainWindow: () => windowService.getMainWindow(),
  isTrustedIpcSender,
  sidecarInvoke,
});
const notificationFiles = new NotificationFileService({
  getMainWindow: () => windowService.getMainWindow(),
  isTrustedIpcSender,
});
const mediaDownloads = new MediaDownloadService({
  assertMayWrite: assertAccountWrite,
  cancelSidecarDownload: (downloadId) => sidecarService.cancelMediaDownload(downloadId),
  getDownloadsDir: () => app.getPath("downloads"),
  getMainWindow: () => windowService.getMainWindow(),
  getStagingDir: () => path.join(app.getPath("userData"), "download-staging"),
  invokeSidecar: (command, args) => sidecarService.invoke(command, args),
  isTrustedIpcSender,
  policy: appDocumentPolicy,
});
const mediaPlayback = new MediaPlaybackProtocolService({
  policy: appDocumentPolicy,
  sidecarInvoke: (command, args) => sidecarService.invoke(command, args),
});
const thumbnailCache = new ThumbnailCacheService({
  assertMayWrite: assertAccountWrite,
  isTrustedIpcSender,
  policy: appDocumentPolicy,
  sidecarInvoke: (command, args) => sidecarService.invoke(command, args),
});
const oauthService = new BrowserOAuthService({
  prepareLogin: (request) => sidecarInvoke("prepare_oauth_login", request),
  isTrustedIpcSender: event => !signingInClosed && isTrustedIpcSender(event),
  showMainWindow: () => windowService.showMainWindow(),
});
const qrLoginService = new QrLoginService({ invoke: sidecarInvoke, isTrustedIpcSender });
const ssoService = new BrowserSsoService({
  buildLoginUrl: async (request) => {
    const result = await sidecarInvoke("prepare_sso_login", request);
    if (typeof result !== "string") throw new Error("Invalid browser sign-in response");
    return result;
  },
  isDev,
  isTrustedIpcSender: event => !signingInClosed && isTrustedIpcSender(event),
  linuxPortalDesktopFileName,
  showMainWindow: () => windowService.showMainWindow(),
});
const trayService = new TrayService({
  desktopRoot,
  isDev,
  onQuitRequested: () => { void requestUserExit("quit"); },
  showMainWindow: () => windowService.showMainWindow(),
});
const systemThemeService = new SystemThemeService({
  getMainWindow: () => windowService.getMainWindow(),
  isTrustedIpcSender,
  isTrustedFrame: (win) => isTrustedAppFrame(win.webContents.mainFrame, win, appDocumentPolicy),
  isWaylandSession: isNativeWaylandSession,
  isForcedX11,
  isDev,
  hasActiveTransfers: () => mediaDownloads.activeDownloads > 0 || sidecarService.hasActiveTransfers,
  requestRelaunch: async () => {
    await requestUserExit("relaunch");
    return preparation.mayCloseWindow;
  },
});

const desktopUpdates = new DesktopUpdates(status => {
  const win = windowService.getMainWindow();
  if (win && isTrustedAppFrame(win.webContents.mainFrame, win, appDocumentPolicy)) {
    win.webContents.send("update-status-changed", status);
  }
});
const preparation = new QuitPreparation({
  rendererAvailable: () => {
    const win = windowService.getMainWindow();
    return !!(requestDraftFlush && rendererCanReceiveAppCommands && win && !win.isDestroyed()
      && !win.webContents.isDestroyed() && !win.webContents.isCrashed());
  },
  flushDrafts: async mode => {
    const win = windowService.getMainWindow();
    if (!requestDraftFlush || !rendererCanReceiveAppCommands) return mode === "resume";
    return requestDraftFlush(win, mode === "resume" && recoveredCore ? "resume-core" : mode);
  },
  drain: async () => {
    await Promise.all([
      notificationService.flush(),
      finishRendererStorageCleanup(),
      finishEmbedSessionCleanup(),
      Promise.resolve().then(() => urlPreviewService.clear()),
      Promise.resolve().then(() => remoteAnimationIpc?.clear()),
      clearThirdPartySessionData(session.defaultSession, appDocumentPolicy).catch(() => {}),
    ]);
  },
  stopCore: async () => {
    signingInClosed = true;
    await mediaDownloads.prepareForShutdown();
    windowsScreenSharePicker?.cancelActive();
    qrLoginService.shutdown();
    oauthService.cancelPendingLogin();
    ssoService.cancelPendingLogin(new Error("SSO login cancelled."));
    await sidecarService.dispose();
    await displayMedia.releaseApplicationAudioCapture();
  },
  resumeCore: async () => {
    await sidecarService.resumeAfterQuitFailure();
    if (!profileOwned && !await openAccountStorage()) throw new Error("Core storage is unavailable");
    qrLoginService.resumeAfterRestart();
    signingInClosed = false;
    recoveredCore = true;
  },
  finish: async intent => {
    const checkIntent = () => {
      if (systemExit || userRequestGeneration !== powerGeneration) throw new Error("Interrupted update");
    };
    if (intent === "update" || (intent === "quit" && desktopUpdates.canInstallOnQuit && !systemExit && userRequestGeneration === powerGeneration)) {
      checkIntent();
      return desktopUpdates.handoff(intent === "update", checkIntent);
    }
    if (intent === "relaunch" && !systemExit) {
      return () => {
        const relaunchOptions = resolveRelaunchOptions({
          isDev,
          platform: process.platform,
          appImagePath: process.env.APPIMAGE,
          argv: process.argv,
        });
        if (relaunchOptions) {
          app.relaunch(relaunchOptions);
        } else {
          app.relaunch();
        }
        app.quit();
      };
    }
    return () => app.quit();
  },
  report: error => {
    console.error(`[quit-preparation] Quit preparation failed: ${formatSanitizedError(error)}`);
    windowService.showMainWindow();
    if (error instanceof Error && error.message === "drafts") {
      dialog.showErrorBox("Drafts have not been saved", "Tungstn could not finish saving your drafts securely. Retry saving in the composer before quitting.");
    } else {
      dialog.showErrorBox("Tungstn could not finish quitting", "Your window will stay open. You can try again.");
    }
  },
});
function requestUserExit(intent: QuitIntent) {
  if (!preparation.busy) { userRequestGeneration = powerGeneration; recoveredCore = false; }
  return preparation.request(intent);
}

// --- IPC ---

function setupIpc(): void {
  registerEmergencyKitIpc({ getMainWindow: () => windowService.getMainWindow(), isTrustedIpcSender });
  registerNavigationClickIpc(() => windowService.getMainWindow(), isTrustedIpcSender);
  registerDesktopUpdateIpc(desktopUpdates, isTrustedIpcSender, () => windowService.getMainWindow(),
    () => mediaDownloads.activeDownloads > 0 || sidecarService.hasActiveTransfers, () => requestUserExit("update"));
  requestDraftFlush = registerLocalDraftIpc(isTrustedIpcSender, assertAccountWrite);
  finishRendererStorageCleanup = registerRendererStartupIpc({
    isTrustedIpcSender,
    onClearAllStorage: () => {
      urlPreviewService.clear();
      remoteAnimationIpc?.clear();
      return clearThirdPartySessionData(session.defaultSession, appDocumentPolicy);
    },
    onRendererFatal: (webContentsId, failure) => {
      windowService.handleRendererFatal(webContentsId, failure);
    },
    onRendererReady: (webContentsId) => {
      windowService.handleRendererReady(webContentsId);
    },
  });

  finishEmbedSessionCleanup = registerEmbedSessionIpc({
    isTrustedIpcSender,
    onClearPreviewCache: () => {
      urlPreviewService.clear();
      remoteAnimationIpc?.clear();
    },
    clearThirdPartyStorage: () => clearThirdPartySessionData(session.defaultSession, appDocumentPolicy),
  });

  registerCoreCommandIpc({
    isDev,
    isTrustedIpcSender,
    prepareArgs: (event, command, args) => displayMedia.prepareNativeScreenShareArgs(event, command, args),
    ...(windowsScreenSharePicker
      ? {
          windowsScreenShareInvoke: (event: IpcMainInvokeEvent, args: unknown) =>
            displayMedia.invokeWindowsNativeScreenShare(event, args, sidecarInvoke),
        }
      : {}),
    onLogout: reconcileAccounts,
    beforeLogin: async () => {
      await finishRendererStorageCleanup();
      await finishEmbedSessionCleanup();
      await reconcileAccounts();
    },
    sidecarInvoke,
    qrLoginInvoke: (event, command, args) => qrLoginService.invoke(event, command, args),
  });

  registerUploadFileIpc(isTrustedIpcSender);
  registerAttachmentUploadIpc({
    isDev,
    isTrustedIpcSender,
    sidecarInvoke: (command, args) => sidecarService.invoke(command, args),
    cancelAttachmentUpload: (uploadId) => sidecarService.cancelAttachmentUpload(uploadId),
  });
  registerStagedImageUploadIpc({
    isDev,
    isTrustedIpcSender,
    sidecarInvoke: (command, args) => sidecarService.invoke(command, args),
  });

  avatarImages.registerIpc();

  displayMedia.registerIpc();
  windowsScreenSharePicker?.registerIpc();
  registerPlatformIpc({ isTrustedIpcSender });
  systemThemeService.registerIpc();
  remoteAnimationIpc = registerRemoteAnimationIpc(
    isTrustedIpcSender,
    url => sidecarService.invoke("fetch_remote_animated_image", { url }),
  );
  mediaDownloads.registerIpc();
  registerSoundboardAudioIpc({
    isTrustedIpcSender,
    sidecarInvoke: (command, args) => sidecarService.invoke(command, args),
  });
  thumbnailCache.registerIpc();
  notificationService.registerIpc();
  notificationFiles.registerIpc();
  ssoService.registerIpc();
  oauthService.registerIpc();
  registerWindowControlIpc({
    isDev,
    getMainWindow: () => windowService.getMainWindow(),
    isMainWindowVisible: () => windowService.isMainWindowVisible(),
    isTrustedIpcSender,
  });
}

// --- App lifecycle ---

function refuseInsecureCredentialStorage(
  reason: string,
  backend: string,
  recovery: string,
): false {
  startupAborted = true;
  console.error(
    `[secure-storage] Refusing insecure credential storage (${reason}; backend=${backend})`,
  );
  dialog.showErrorBox(
    "Secure storage unavailable",
    `Tungstn requires operating-system-protected credential storage and will not use an insecure fallback. ${recovery}`,
  );
  app.quit();
  return false;
}

function ensureSecureCredentialStorage(): boolean {
  const encryptionAvailable = safeStorage.isEncryptionAvailable();
  if (process.platform !== "linux") {
    if (encryptionAvailable) {
      console.info(
        "[secure-storage] Using operating-system credential storage",
      );
      return true;
    }
    return refuseInsecureCredentialStorage(
      "unavailable",
      "platform-native",
      "Unlock or repair the system credential store, then restart Tungstn.",
    );
  }

  const backend = safeStorage.getSelectedStorageBackend();
  const assessment = assessLinuxSecureStorage(backend, encryptionAvailable);
  if (assessment.secure) {
    console.info(`[secure-storage] Using ${backend}`);
    return true;
  }

  return refuseInsecureCredentialStorage(
    assessment.reason,
    backend,
    "Start or unlock a Secret Service provider or KWallet, then restart Tungstn.",
  );
}

const singleInstanceLock = app.requestSingleInstanceLock();

if (!singleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", (_event, argv) => {
    const ssoUrl = ssoService.findProtocolUrl(argv);
    if (ssoUrl && ssoService.handleProtocolUrl(ssoUrl)) return;

    const commandId = parseCommandArg(argv);
    if (commandId) queueAppCommand(commandId);
    windowService.showMainWindow();
  });
}

app.on("open-url", (event, url) => {
  event.preventDefault();
  ssoService.handleProtocolUrl(url);
});

app.whenReady().then(async () => {
  if (!singleInstanceLock) return;
  if (!ensureSecureCredentialStorage()) return;
  const permissionsHelper = sidecarRuntime.getSidecarPath();
  try {
    const { stdout } = await promisify(execFile)(permissionsHelper,
      ["--prepare-desktop-storage", app.getPath("userData"), app.getPath("sessionData")],
      { windowsHide: true });
    const keyDirectory: unknown = JSON.parse(stdout);
    if (typeof keyDirectory !== "string" || !path.isAbsolute(keyDirectory)) throw new Error("Invalid storage path");
    coreKeyDirectory = keyDirectory;
    await uploadFileGrants.initialize();
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
      const description = describeNativeProfileFailure({
        report: null,
        exitCode: null,
        signal: null,
        spawnErrorCode: "ENOENT",
      });
      console.error(`[storage-startup] Failed to launch sidecar helper (reason=${description.logReason})`);
      dialog.showErrorBox(description.title, `${description.message}\n\n${description.detail}`);
      startupAborted = true;
      app.quit();
      return;
    }
    refuseInsecureCredentialStorage("profile permissions", "filesystem",
      "Check that your account owns the Tungstn profile and can write to it, then restart.");
    return;
  } finally { sidecarRuntime.cleanupSidecarPath(permissionsHelper); }
  await initializeNativeI18n(app.getLocale());
  ensureLinuxPortalAppInfo({
    appDisplayName,
    desktopRoot,
    isDev,
    linuxPortalAppId,
    linuxPortalDesktopFileName,
    ssoRedirectMimeType: SSO_REDIRECT_MIME_TYPE,
  });
  ssoService.registerProtocolClient();

  // Lock session frame navigations and privacy policies before any WebContents loads.
  disableSessionBackgroundNetworking(session.defaultSession);
  registerSessionNavigationLock(session.defaultSession, appDocumentPolicy);
  configureSessionPrivacyUserAgent(session.defaultSession, app);
  registerEmbedNetworkPolicy(
    session.defaultSession,
    () => windowService.getMainWindow(),
    appDocumentPolicy,
  );

  // Allow the renderer to request microphone/camera via getUserMedia.
  if (!isDev) {
    registerAppProtocol(session.defaultSession, __dirname);
  }
  await clearThirdPartySessionData(session.defaultSession, appDocumentPolicy).catch((error) => {
    console.warn("[privacy] Startup third-party storage cleanup failed:", error);
  });
  registerAppMediaPermissions(session.defaultSession, () => windowService.getMainWindow(), appDocumentPolicy);
  displayMedia.registerDisplayMediaRequestHandler();

  await mediaDownloads.pruneAbandonedWrites();
  await videoPresentation.start();
  sidecarService.start();
  sidecarService.watchBinary();
  setupIpc();
  if (!await openAccountStorage({ allowRetry: true })) return;
  startupCompleted = true;
  mediaPlayback.registerMxcProtocol();
  mediaPlayback.registerPlaybackProtocol();
  thumbnailCache.registerProtocol();
  mediaDownloads.registerProtocol();
  powerMonitor.on("lock-screen", () => windowService.setScreenLocked(true));
  powerMonitor.on("unlock-screen", () => windowService.setScreenLocked(false));
  powerMonitor.on("resume", () => {
    windowService.setSystemSuspended(false);
    desktopUpdates.wake();
  });
  powerMonitor.on("suspend", () => {
    powerGeneration++;
    windowService.setSystemSuspended(true);
  });
  powerMonitor.on("shutdown", () => { systemExit = true; });
  if (process.platform === "darwin") {
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { label: app.name, submenu: [
        { role: "about" }, { type: "separator" }, { role: "services" }, { type: "separator" },
        { role: "hide" }, { role: "hideOthers" }, { role: "unhide" }, { type: "separator" },
        { label: "Quit " + app.name, accelerator: "Command+Q", click: () => { void requestUserExit("quit"); } },
      ] }, { role: "fileMenu" }, { role: "editMenu" }, { role: "viewMenu" }, { role: "windowMenu" },
    ]));
  }
  trayService.create();
  windowService.createWindow();

  const commandId = parseCommandArg(process.argv);
  if (commandId) queueAppCommand(commandId);

  app.on("activate", () => {
    // Dock icon clicked — show the window if it exists but is hidden.
    windowService.showMainWindow();
  });
});

app.on("before-quit", (event) => {
  if (preparation.mayCloseWindow || !requestDraftFlush || !startupCompleted) return;
  event.preventDefault();
  void preparation.request("ordinary");
});

app.on("window-all-closed", () => {
  // Never quit on window close. On Windows/Linux the app lives in the tray;
  // on macOS the Dock is the persistent app surface.
});

app.on("quit", () => {
  mediaDownloads.cancelAllForShutdown();
  desktopUpdates.stop();
  trayService.destroy();
  systemThemeService.dispose();
  avatarImages.dispose();
  videoPresentation.close();
  notificationService.dispose();
  void sidecarService.dispose();
});
