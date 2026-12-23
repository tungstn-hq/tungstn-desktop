// Run with Electron after electron:compile. Reuses the production bridge, sandboxed preload,
// and WebGPU shader; this application opens a separate fixture window, never joins a room.
const { app, BrowserWindow, ipcMain, protocol, sharedTexture } = require("electron");
const path = require("node:path");
const fs = require("node:fs");
const { NativeVideoPresentationService } = require("../electron-dist/native-video-presentation.js");
require("../electron-dist/chromium-flags.js").configureChromiumFlags();

if (process.argv.includes("--reject-first-import")) {
  const importTexture = sharedTexture.importSharedTexture.bind(sharedTexture);
  let rejectNext = true;
  sharedTexture.importSharedTexture = (options) => {
    if (rejectNext && options.textureInfo.handle.nativePixmap) {
      rejectNext = false;
      throw new Error("Intentional qualification import rejection");
    }
    return importTexture(options);
  };
}

protocol.registerSchemesAsPrivileged([{ scheme: "tungstn-video-fixture", privileges: { secure: true, standard: true, supportFetchAPI: true } }]);
let window;
let service;
ipcMain.on("core-command-ids", (event) => { event.returnValue = []; });
ipcMain.on("renderer-ready", () => {});
app.whenReady().then(async () => {
  window = new BrowserWindow({ title: "Tungstn video qualification fixture", width: 960, height: 540, webPreferences: {
    sandbox: true, contextIsolation: true, preload: path.resolve(__dirname, "../electron-dist/preload.js"),
  } });
  window.webContents.on("console-message", (event) => console.log(event.message));
  let ready = false;
  service = new NativeVideoPresentationService({ addonPath: path.resolve(__dirname, "../../target/debug/tungstn-media-presenter.node"),
    getMainWindow: () => window, isRendererReady: () => ready });
  service.start();
  const html = `<!doctype html><style>body{margin:0;background:#111;color:white;font:16px system-ui}#status{padding:12px}canvas{width:100vw;height:calc(100vh - 50px);object-fit:contain}</style><div id="status">Waiting for a fixture frame</div><canvas width="1920" height="1080"></canvas>`;
  protocol.handle("tungstn-video-fixture", () => new Response(html, { headers: { "content-type": "text/html" } }));
  await window.loadURL("tungstn-video-fixture://video/");
  const source = fs.readFileSync(path.resolve(__dirname, "../src/features/voice/presentation/native-video-webgpu.ts"), "utf8");
  // Strip types with the installed TypeScript compiler; the production presenter has no
  // runtime imports. This keeps the qualification shader identical to the application.
  const ts = require("typescript");
  const code = ts.transpile(source, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 }).replace(/export /g, "");
  await window.webContents.executeJavaScript(`(async () => {
    ${code}
    const canvas = document.querySelector('canvas');
    const presenter = await createNativeWebGpuPresenter(canvas);
    window.fixture = { frames: 0, webgpu: !!presenter, failed: 0 };
    window.electronAPI.onNativeVideoFrame(async (imported, metadata) => {
      document.querySelector("#status").textContent = (metadata.preparationPath === "direct" ? "GPU surface import" : "CPU compatibility copy") + " · reference fixture";
      const frame = imported.getVideoFrame();
      try {
        if (presenter) { presenter.present({ frame }); await presenter.checkHealth(); }
        else canvas.getContext('2d').drawImage(frame, 0, 0);
        window.fixture.frames++;
      } catch (error) { window.fixture.failed++; console.error(String(error)); }
      finally { frame.close(); }
    });
  })()`);
  ready = true;
  console.log(JSON.stringify({ environment: service.sidecarEnvironment(), versions: process.versions,
    ozonePlatform: app.commandLine.getSwitchValue("ozone-platform") || "auto",
    gpu: await app.getGPUInfo("complete") }));
  let previousFrames = -1;
  setInterval(async () => {
    if (window.isDestroyed()) return;
    const stats = await window.webContents.executeJavaScript("window.fixture");
    if (stats.frames !== previousFrames) {
      console.log(JSON.stringify(stats));
      fs.writeFileSync("/tmp/tungstn-fixture.png", (await window.webContents.capturePage()).toPNG());
      previousFrames = stats.frames;
    }
  }, 1000).unref();
});
app.on("before-quit", () => service?.close());
app.on("window-all-closed", () => app.quit());
