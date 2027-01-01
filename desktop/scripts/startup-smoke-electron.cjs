const crypto = require("node:crypto");
const path = require("node:path");
const { app, BrowserWindow, safeStorage, session } = require("electron");
const assert = require("node:assert/strict");
const { registerCoreCommandIpc } = require("../electron-dist/core-command-ipc.js");
const { registerRendererStartupIpc } = require("../electron-dist/renderer-startup-ipc.js");
const { APP_DOCUMENT_URL, createAppSenderValidator, isTrustedAppFrame } = require("../electron-dist/security.js");
const { clearThirdPartySessionData } = require("../electron-dist/embed-policy.js");
const { registerEmbedSessionIpc } = require("../electron-dist/embed-session-ipc.js");
const { SystemThemeService } = require("../electron-dist/system-theme-ipc.js");
const { registerWindowControlIpc } = require("../electron-dist/window-controls.js");
const { registerAppMediaPermissions } = require("../electron-dist/media-permissions.js");
const { registerAppProtocol } = require("../electron-dist/app-protocol.js");
const { registerPrivilegedProtocolSchemes } = require("../electron-dist/protocols.js");
registerPrivilegedProtocolSchemes();
const { MediaPlaybackProtocolService } = require("../electron-dist/media-playback-protocol.js");
const { registerSoundboardAudioIpc } = require("../electron-dist/soundboard-audio-ipc.js");
const { registerDesktopUpdateIpc } = require("../electron-dist/desktop-update-ipc.js");
const { MainWindowService } = require("../electron-dist/window.js");
const { QrLoginService } = require("../electron-dist/qr-login.js");
const { SidecarShutdownDialogs } = require("../electron-dist/sidecar-shutdown-dialogs.js");
const { initializeNativeI18n } = require("../electron-dist/native-i18n.js");
const { registerLocalDraftIpc } = require("../electron-dist/local-draft-ipc.js");
const { registerNavigationClickIpc, queueNotificationNavigation } = require("../electron-dist/navigation-click-ipc.js");
const { checkQrWindowRestore } = require("./startup-smoke-qr-restore.cjs");

// Exercise media permission handling without accessing a camera or microphone.
app.commandLine.appendSwitch("use-fake-device-for-media-stream");

const userDataPath = process.env.TUNGSTN_SMOKE_USER_DATA;
if (userDataPath) {
  app.setPath("userData", userDataPath);
}

let isQuitting = false;
let didFinish = false;
let stabilizationTimeout;
let requestDraftFlush;
let afterReloadReady;

const windowService = new MainWindowService({
  dirname: path.resolve(__dirname, "../electron-dist"),
  isDev: false,
  isQuitting: () => isQuitting,
  onWindowCreated: (window) => qrLoginService.attachWindow(window),
  onDidStartLoading: () => {},
  rendererStartupTimeoutMs: 1_000,
  onRendererReady: () => {
    if (didFinish) { afterReloadReady?.(); return; }
    didFinish = true;
    process.stdout.write("[startup-smoke] renderer-ready\n");
    stabilizationTimeout = setTimeout(() => {
      void checkSessionRestoreRetry().then(checkHashNavigation).then(checkSoundboardAudioIpcAndCorsLockdown).then(checkNavigationAndDraftIpc).then(checkQrOwnership).then(checkShutdownDialog).then(() => {
        process.stdout.write("[startup-smoke] renderer-stable\n");
        isQuitting = true;
        app.quit();
      }).catch((error) => {
        console.error("[startup-smoke] runtime check failed", error);
        app.exit(1);
      });
    }, 1_500);
  },
});

const documentPolicy = {
  isDev: false,
};
const isTrustedIpcSender = createAppSenderValidator(() => windowService.getMainWindow(), documentPolicy);
// A synthetic sidecar exercises the actual document lifecycle and preload IPC;
// this fixture never creates a Matrix session or contacts a rendezvous server.
const qrAttempts = new Map();
const qrListFault = { reject: null, onFailure: null };
const qrCodes = [];
const qrContinuations = [];
let qrSequence = 0;
let restoreNeedsRetry = true;
let restoreRequests = 0;
const qrLoginService = new QrLoginService({
  isTrustedIpcSender,
  invoke: async (command, args) => {
    switch (command) {
      case "begin_qr_login": {
        const id = `00000000-0000-4000-8000-${String(++qrSequence).padStart(12, "0")}`;
        qrAttempts.set(id, { stage: "showing_qr", bytes: [0, 255, 42] });
        return id;
      }
      case "list_qr_logins":
        if (qrListFault.reject) await qrListFault.reject();
        return [...qrAttempts].map(([attempt_id, progress]) => ({ attempt_id, progress }));
      case "qr_login_status": return qrAttempts.get(args.attemptId);
      case "continue_qr_login":
        qrContinuations.push(args.attemptId);
        return qrAttempts.get(args.attemptId)?.outcome?.result?.Ok?.Success
          ? { status: "current", client_id: "synthetic@example.invalid", newly_signed_in: true }
          : { status: "unavailable" };
      case "submit_qr_login_code":
        qrCodes.push({ attemptId: args.attemptId, code: args.code });
        qrAttempts.set(args.attemptId, { stage: "waiting_for_approval", user_code: "TEST-ONLY" });
        return null;
      case "cancel_qr_login":
        if (qrAttempts.get(args.attemptId)?.stage !== "finished") qrAttempts.set(args.attemptId, { stage: "cancelling" });
        return null;
      case "release_qr_login": qrAttempts.delete(args.attemptId); return null;
      default: throw new Error("Unexpected QR fixture command");
    }
  },
});

registerCoreCommandIpc({
  isDev: false,
  isTrustedIpcSender,
  sidecarInvoke: async (command, args) => {
    if (command !== "restore_sessions") return null;
    assert.equal(args?.includeStatus, true);
    restoreRequests++;
    return { client_ids: [], needs_retry: restoreNeedsRetry };
  },
  qrLoginInvoke: async (event, command, args) => {
    try { return await qrLoginService.invoke(event, command, args); }
    catch (error) {
      if (command === "list_qr_logins") qrListFault.onFailure?.();
      throw error;
    }
  },
  onLogout: () => {},
});
function createSmokeWavFixture() {
  const sampleRate = 8_000;
  const numSamples = 800;
  const dataSize = numSamples * 2;
  const wav = Buffer.alloc(44 + dataSize);
  wav.write("RIFF", 0, "latin1");
  wav.writeUInt32LE(36 + dataSize, 4);
  wav.write("WAVE", 8, "latin1");
  wav.write("fmt ", 12, "latin1");
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36, "latin1");
  wav.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < numSamples; i += 1) {
    const sample = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 4000);
    wav.writeInt16LE(sample, 44 + i * 2);
  }
  return wav;
}

const smokeSoundboardWav = createSmokeWavFixture();
const smokeSoundboardSha256 = `base64:${crypto.createHash("sha256").update(smokeSoundboardWav).digest("base64")}`;
// Valid 1x1 transparent PNG for verifying non-CORS <img> playback under corsEnabled: false.
const smokeTinyPngBase64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
let mediaPlaybackFetches = 0;
const mediaPlayback = new MediaPlaybackProtocolService({
  sidecarInvoke: async (command) => {
    mediaPlaybackFetches += 1;
    if (command === "fetch_media") {
      return {
        data: smokeTinyPngBase64,
        mimeType: "image/png",
      };
    }
    return null;
  },
});

const systemThemeService = new SystemThemeService({
  getMainWindow: () => windowService.getMainWindow(),
  isTrustedIpcSender,
  isTrustedFrame: (win) => isTrustedAppFrame(win.webContents.mainFrame, win, documentPolicy),
  isDev: false,
});

registerWindowControlIpc({ isTrustedIpcSender, getMainWindow: () => windowService.getMainWindow() });
registerSoundboardAudioIpc({
  isTrustedIpcSender,
  sidecarInvoke: async (_command, args) => {
    assert.equal(args.clientId, "smoke@example.invalid");
    assert.equal(args.mxc, "mxc://example.invalid/smoke-clip");
    return {
      data: smokeSoundboardWav.toString("base64"),
      contentType: "application/octet-stream",
      sha256: smokeSoundboardSha256,
    };
  },
});

function waitForUi(expression) {
  return windowService.getMainWindow().webContents.executeJavaScript(`new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { clearInterval(interval); reject(new Error("Expected renderer state did not appear")); }, 5000);
    const interval = setInterval(() => {
      if (${expression}) { clearInterval(interval); clearTimeout(timeout); resolve(true); }
    }, 25);
  })`);
}

async function checkSessionRestoreRetry() {
  const sender = windowService.getMainWindow().webContents;
  const retry = 'document.querySelector(\'main [role="status"] button\')';
  await waitForUi(retry);
  assert.equal(restoreRequests, 1);
  restoreNeedsRetry = false;
  await sender.executeJavaScript(`${retry}.click()`);
  await waitForUi('document.querySelector(\'form button[type="submit"]\')');
  assert.equal(restoreRequests, 2);
  process.stdout.write("[startup-smoke] session-restore-retry\n");
}

async function checkQrOwnership() {
  if (process.platform === "darwin") {
    await checkQrWindowRestore(windowService, qrAttempts, qrListFault);
    process.stdout.write("[startup-smoke] qr-macos-window-restore\n");
  }
  const window = windowService.getMainWindow();
  const sender = window.webContents;
  assert.equal(await sender.executeJavaScript('document.body.textContent.includes("Try QR sign-in (development)")'), false);
  const invoke = (command, args = {}) => sender.executeJavaScript(
    `window.electronAPI.coreCommands[${JSON.stringify(command)}](${JSON.stringify(args)})`,
  );
  const success = { stage: "finished", outcome: {
    result: { Ok: { Success: { client_id: "historical@example.invalid" } } },
    local_cleanup_pending: false, sync_started: true,
  } };
  const completed = await invoke("begin_qr_login", { rendezvousUrl: "https://synthetic.example.org" });
  qrAttempts.set(completed, success);
  await invoke("qr_login_status", { attemptId: completed });
  assert.deepEqual(await invoke("continue_qr_login", { attemptId: completed }), {
    status: "current", client_id: "synthetic@example.invalid", newly_signed_in: true,
  });
  assert.deepEqual(qrContinuations, [completed]);
  const continuationReload = new Promise((resolve) => { afterReloadReady = resolve; });
  sender.reload();
  await continuationReload;
  afterReloadReady = null;
  await assert.rejects(invoke("continue_qr_login", { attemptId: completed }));
  assert.deepEqual(qrContinuations, [completed]);
  await invoke("list_qr_logins");
  await invoke("release_qr_login", { attemptId: completed });
  const first = await invoke("begin_qr_login", { rendezvousUrl: "https://synthetic.example.org" });
  assert.deepEqual(await invoke("qr_login_status", { attemptId: first }), { stage: "showing_qr", bytes: [0, 255, 42] });
  qrAttempts.set(first, { stage: "confirm_code" });
  await assert.rejects(invoke("submit_qr_login_code", { attemptId: first, code: 100 }));
  assert.deepEqual(qrCodes, []);
  await invoke("submit_qr_login_code", { attemptId: first, code: 0 });
  assert.deepEqual(qrCodes, [{ attemptId: first, code: 0 }]);
  assert.deepEqual(await invoke("qr_login_status", { attemptId: first }), { stage: "waiting_for_approval", user_code: "TEST-ONLY" });
  process.stdout.write("[startup-smoke] qr-code-transport-and-production-gate\n");
  const ready = new Promise((resolve) => { afterReloadReady = resolve; });
  sender.reload();
  await ready;
  afterReloadReady = null;
  assert.deepEqual(await invoke("list_qr_logins"), [{ attempt_id: first, progress: { stage: "cancelling" } }]);
  assert.equal(qrAttempts.get(first).stage, "cancelling");
  qrAttempts.set(first, { stage: "finished", outcome: {
    result: { Ok: { SsoCleanupFailed: { user_id: "@synthetic:example.invalid", device_id: "UNUSED-SMOKE" } } },
    local_cleanup_pending: true, sync_started: false,
  } });
  const clickButton = (label) => sender.executeJavaScript(
    `Array.from(document.querySelectorAll("button")).find(button => button.textContent === ${JSON.stringify(label)}).click()`,
  );
  await waitForUi('Array.from(document.querySelectorAll("button")).some(button => button.textContent === "Review result")');
  await clickButton("Review result");
  await waitForUi('document.querySelector(\'[role="dialog"]\')?.textContent.includes("UNUSED-SMOKE")');
  assert.equal(await sender.executeJavaScript('document.querySelector(\'[role="dialog"]\').textContent.includes("local sign-in files")'), true);
  await clickButton("Later");
  await waitForUi('!document.querySelector(\'[role="dialog"]\')');
  assert.equal(qrAttempts.has(first), true);
  await clickButton("Review result");
  await waitForUi('!!document.querySelector(\'[role="dialog"]\')');
  await clickButton("I've reviewed this result");
  await waitForUi('!document.querySelector("aside") && !document.querySelector(\'[role="dialog"]\')');
  assert.equal(qrAttempts.has(first), false);
  assert.deepEqual(await invoke("list_qr_logins"), []);
  process.stdout.write("[startup-smoke] qr-renderer-review\n");
  const second = await invoke("begin_qr_login", { rendezvousUrl: "https://synthetic.example.org" });
  window.close();
  assert.equal(window.isDestroyed(), false);
  assert.equal(window.isVisible(), false);
  assert.equal(qrAttempts.get(second).stage, "cancelling");
  await waitForUi('document.visibilityState === "hidden"');
  windowService.showMainWindow();
  await waitForUi('document.visibilityState === "visible" && document.hasFocus()');
  assert.deepEqual(await invoke("qr_login_status", { attemptId: second }), { stage: "cancelling" });
  await waitForUi('document.querySelector("aside")?.textContent.includes("Cleanup is still in progress")');
  process.stdout.write("[startup-smoke] qr-document-ownership\n");
  const hiddenSuccess = await invoke("begin_qr_login", { rendezvousUrl: "https://synthetic.example.org" });
  qrAttempts.set(hiddenSuccess, success);
  await invoke("qr_login_status", { attemptId: hiddenSuccess });
  assert.equal((await invoke("continue_qr_login", { attemptId: hiddenSuccess })).status, "current");
  window.close();
  await waitForUi('document.visibilityState === "hidden"');
  windowService.showMainWindow();
  await waitForUi('document.visibilityState === "visible" && document.hasFocus()');
  await assert.rejects(invoke("continue_qr_login", { attemptId: hiddenSuccess }));
  assert.deepEqual(qrContinuations, [completed, hiddenSuccess]);
  assert.deepEqual(await invoke("qr_login_status", { attemptId: hiddenSuccess }), success);
  process.stdout.write("[startup-smoke] qr-current-account-continuation\n");
}

async function checkShutdownDialog() {
  await initializeNativeI18n(app.getLocale());
  const dialogs = new SidecarShutdownDialogs(() => windowService.getMainWindow());
  const controller = new AbortController();
  // Model the exact child's completion while the native wait prompt is open.
  // This must dismiss it as Keep waiting, without authorizing a force stop.
  const timer = setTimeout(() => controller.abort(), 200);
  try {
    assert.equal(await dialogs.waitOrForce("quit", controller.signal), "wait");
  } finally {
    clearTimeout(timer);
  }
  await dialogs.review({ report: {
    version: 1, qr_drain_complete: true, remote_cleanup_failed: false, local_cleanup_pending: false,
  }, forced: false });
  process.stdout.write("[startup-smoke] qr-shutdown-dialog\n");
}

async function checkHashNavigation() {
  const sender = windowService.getMainWindow().webContents;
  assert.equal(new URL(sender.getURL()).href.split("#")[0], APP_DOCUMENT_URL);
  await sender.executeJavaScript('window.location.hash = "/login?smoke=1"; undefined');
  assert.equal(isTrustedIpcSender({ sender, senderFrame: sender.mainFrame }), true);
  assert.equal(typeof await sender.executeJavaScript("window.electronAPI.getWindowActive()"), "boolean");
  process.stdout.write("[startup-smoke] hash-navigation\n");
  const tracks = await sender.executeJavaScript(`(async () => {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: true });
    const kinds = stream.getTracks().map((track) => track.kind).sort();
    stream.getTracks().forEach((track) => track.stop());
    return kinds;
  })()`);
  assert.deepEqual(tracks, ["audio", "video"]);
  process.stdout.write("[startup-smoke] media-permissions\n");
}

async function checkSoundboardAudioIpcAndCorsLockdown() {
  const sender = windowService.getMainWindow().webContents;
  const mainResult = await sender.executeJavaScript(`(async () => {
    const res = await window.electronAPI.readSoundboardAudio({
      accountId: "smoke@example.invalid",
      mxc: "mxc://example.invalid/smoke-clip",
      sha256: ${JSON.stringify(smokeSoundboardSha256)},
    });
    const isUint8Array = res.bytes instanceof Uint8Array;
    const byteLength = res.bytes.byteLength;
    const dedicatedBuffer = res.bytes.byteOffset === 0 && res.bytes.buffer.byteLength === byteLength;
    const ctx = new AudioContext();
    let decodedDuration = 0;
    try {
      const arrayBuffer = res.bytes.buffer.slice(res.bytes.byteOffset, res.bytes.byteOffset + byteLength);
      const decoded = await ctx.decodeAudioData(arrayBuffer);
      decodedDuration = decoded.duration;
    } finally {
      await ctx.close();
    }

    let soundboardFetchBlocked = false;
    try {
      await fetch("tungstn-media-playback://soundboard?accountId=smoke%40example.invalid&mxc=mxc%3A%2F%2Fexample.invalid%2Fsmoke-clip");
    } catch {
      soundboardFetchBlocked = true;
    }

    let mediaFetchBlocked = false;
    try {
      await fetch("tungstn-media-playback://media?clientId=smoke%40example.invalid&source=mxc%3A%2F%2Fexample.invalid%2Fsecret");
    } catch {
      mediaFetchBlocked = true;
    }

    const imgWidth = await new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img.naturalWidth);
      img.onerror = () => reject(new Error("Expected <img> to load tungstn-media-playback://media under corsEnabled: false"));
      img.src = "tungstn-media-playback://media?clientId=smoke%40example.invalid&source=mxc%3A%2F%2Fexample.invalid%2Fallowed-img";
    });

    return {
      isUint8Array,
      byteLength,
      dedicatedBuffer,
      contentType: res.contentType,
      sha256: res.sha256,
      decodedDuration,
      soundboardFetchBlocked,
      mediaFetchBlocked,
      imgWidth,
    };
  })()`);

  assert.equal(mainResult.isUint8Array, true);
  assert.equal(mainResult.byteLength, smokeSoundboardWav.byteLength);
  assert.equal(mainResult.dedicatedBuffer, true);
  assert.equal(mainResult.contentType, "audio/wav");
  assert.equal(mainResult.sha256, smokeSoundboardSha256);
  assert.equal(mainResult.decodedDuration > 0.05, true);
  assert.equal(mainResult.soundboardFetchBlocked, true);
  assert.equal(mainResult.mediaFetchBlocked, true);
  assert.equal(mainResult.imgWidth, 1);
  assert.equal(mediaPlaybackFetches, 1);

  await sender.executeJavaScript(`new Promise((resolve, reject) => {
    const iframe = document.createElement("iframe");
    iframe.id = "smoke-soundboard-subframe";
    iframe.name = "smoke-soundboard-subframe";
    iframe.setAttribute("sandbox", "allow-scripts");
    iframe.src = new URL("login-shader.html", window.location.href).href;
    iframe.onload = () => resolve(true);
    iframe.onerror = () => reject(new Error("Failed to load sandboxed subframe"));
    document.body.appendChild(iframe);
  })`);
  try {
    const childFrame = sender.mainFrame.frames.find((frame) =>
      frame.name === "smoke-soundboard-subframe" && frame.url.endsWith("/login-shader.html"),
    ) ?? sender.mainFrame.frames.find((frame) =>
      frame.url.endsWith("/login-shader.html"),
    );
    assert.ok(childFrame, "Expected sandboxed login-shader subframe");
    assert.equal(
      isTrustedIpcSender({
        sender,
        senderFrame: childFrame,
      }),
      false,
    );
    const subframeResult = await childFrame.executeJavaScript(`(() => ({
      hasElectronApi: typeof window.electronAPI !== "undefined",
      opaqueOrigin: window.origin === "null",
    }))()`);
    assert.equal(subframeResult.hasElectronApi, false);
    assert.equal(subframeResult.opaqueOrigin, true);
  } finally {
    await sender.executeJavaScript(
      'document.getElementById("smoke-soundboard-subframe")?.remove(); undefined',
    );
  }

  // Verify corsEnabled: false blocks cross-origin fetch() purely at the Electron protocol layer
  // (using a zero-CSP document on a dedicated partition so CSP cannot mask a corsEnabled regression).
  const corsCheckSession = session.fromPartition("smoke-cors-check");
  let corsCheckHandlerHits = 0;
  corsCheckSession.protocol.handle("tungstn-media-playback", (request) => {
    corsCheckHandlerHits += 1;
    return mediaPlayback.handlePlaybackRequest(request);
  });
  const corsCheckWin = new BrowserWindow({
    show: false,
    webPreferences: {
      session: corsCheckSession,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  try {
    await corsCheckWin.loadURL("data:text/html,<!doctype html><title>no-csp-cross-origin</title>");
    const corsResult = await corsCheckWin.webContents.executeJavaScript(`(async () => {
      const hasElectronApi = typeof window.electronAPI !== "undefined";
      let mediaFetchBlocked = false;
      try {
        await fetch("tungstn-media-playback://media?clientId=smoke%40example.invalid&source=mxc%3A%2F%2Fexample.invalid%2Fsecret");
      } catch {
        mediaFetchBlocked = true;
      }
      return { hasElectronApi, mediaFetchBlocked };
    })()`);
    assert.equal(corsResult.hasElectronApi, false);
    assert.equal(corsResult.mediaFetchBlocked, true);
    assert.equal(corsCheckHandlerHits, 0);
  } finally {
    corsCheckWin.destroy();
    corsCheckSession.protocol.unhandle("tungstn-media-playback");
  }

  process.stdout.write("[startup-smoke] soundboard-audio-ipc-and-cors-lockdown\n");
}

async function checkNavigationAndDraftIpc() {
  const window = windowService.getMainWindow();
  const sender = window.webContents;
  queueNotificationNavigation("startup-smoke", "!smoke:example.org", "$smoke");
  const target = await sender.executeJavaScript(`new Promise((resolve, reject) => {
    const timer = setTimeout(() => { unlisten(); reject(new Error("Navigation IPC timed out")); }, 2000);
    const unlisten = window.electronAPI.onNotificationClicked((target) => {
      clearTimeout(timer);
      window.electronAPI.acknowledgeNavigation(target.requestId);
      unlisten();
      resolve(target);
    });
  })`);
  assert.equal(target.eventId, "$smoke");
  const encryptionAvailable = safeStorage.isEncryptionAvailable()
    && !(process.platform === "linux" && safeStorage.getSelectedStorageBackend() === "basic_text");
  const draftResult = await sender.executeJavaScript(`(async () => {
    const api = window.electronAPI.localDrafts;
    const clientId = "startup-smoke", roomId = "!smoke:example.org";
    await api.recover(clientId, roomId);
    const initial = await api.list(clientId);
    const snapshot = await api.read(clientId, roomId);
    let restored = null, writeError = null;
    try {
      await api.write(clientId, snapshot.epoch, {
        version: 1, roomId, revision: 1, updatedAt: Date.now(), text: "Smoke draft", reply: null,
      });
      restored = (await api.read(clientId, roomId)).draft?.text;
    } catch (error) { writeError = String(error); }
    const saved = await api.list(clientId);
    await api.clearAccount(clientId);
    return { initial, restored, writeError, saved, cleared: await api.list(clientId) };
  })()`);
  assert.deepEqual(draftResult.initial, []);
  if (encryptionAvailable) {
    assert.equal(draftResult.writeError, null);
    assert.equal(draftResult.restored, "Smoke draft");
    assert.deepEqual(draftResult.saved, ["!smoke:example.org"]);
    process.stdout.write("[startup-smoke] secure-draft-roundtrip\n");
  } else {
    assert.match(draftResult.writeError, /Secure draft storage is unavailable/);
    assert.equal(draftResult.restored, null);
    assert.deepEqual(draftResult.saved, []);
    process.stdout.write("[startup-smoke] insecure-draft-storage-rejected\n");
  }
  assert.deepEqual(draftResult.cleared, []);
  assert.equal(await requestDraftFlush(window), true);
  process.stdout.write("[startup-smoke] navigation-and-drafts\n");
}

registerRendererStartupIpc({
  isTrustedIpcSender,
  onRendererReady: (id) => windowService.handleRendererReady(id),
  onRendererFatal: (id, failure) => {
    windowService.handleRendererFatal(id, failure);
    process.stderr.write(
      `[startup-smoke] renderer-fatal ${JSON.stringify(failure)}\n`,
    );
    isQuitting = true;
    app.exit(1);
  },
});

app.whenReady().then(() => {
  registerAppProtocol(session.defaultSession, path.resolve(__dirname, "../electron-dist"));
  mediaPlayback.registerMxcProtocol();
  mediaPlayback.registerPlaybackProtocol();
  registerDesktopUpdateIpc(
    { status: { phase: "idle", mode: "manual" }, initialize: async () => {}, wake: () => {} },
    isTrustedIpcSender, () => windowService.getMainWindow(), () => false, async () => {},
  );
  registerAppMediaPermissions(session.defaultSession, () => windowService.getMainWindow(), documentPolicy);
  registerEmbedSessionIpc({
    isTrustedIpcSender,
    onClearPreviewCache: () => {},
    clearThirdPartyStorage: () => clearThirdPartySessionData(session.defaultSession, documentPolicy),
  });
  systemThemeService.registerIpc();
  registerNavigationClickIpc(() => windowService.getMainWindow(), isTrustedIpcSender);
  requestDraftFlush = registerLocalDraftIpc(isTrustedIpcSender);
  windowService.createWindow();
});

app.on("before-quit", () => {
  isQuitting = true;
  systemThemeService.dispose();
  qrLoginService.shutdown();
  clearTimeout(stabilizationTimeout);
});

app.on("window-all-closed", () => {
  if (!didFinish) {
    app.exit(1);
  }
});
