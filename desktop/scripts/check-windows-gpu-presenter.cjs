// Explicit GPU qualification with a hidden fixture renderer and synthetic native textures.
const { app, BrowserWindow, ipcMain, sharedTexture } = require("electron");
const { randomBytes } = require("node:crypto");
const { spawn } = require("node:child_process");
const path = require("node:path");
const assert = require("node:assert/strict");
let receiver, producer;
const timeout = setTimeout(() => fail(new Error("GPU fixture timed out")), 20_000);
function fail(error) {
  console.error(error); clearTimeout(timeout); producer?.kill(); receiver?.close(); app.exit(1);
}
process.on("uncaughtException", fail);
process.on("unhandledRejection", fail);
app.whenReady().then(async () => {
  const ready = new Promise((resolve) => ipcMain.once("gpu-fixture-ready", resolve));
  const window = new BrowserWindow({ show: false, width: 128, height: 128,
    webPreferences: { sandbox: false, contextIsolation: true, backgroundThrottling: false,
      preload: path.join(__dirname, "windows-gpu-presenter-preload.cjs") } });
  await window.loadURL("data:text/html,<html><body>Native GPU fixture</body></html>");
  await ready;
  const nonce = randomBytes(16).toString("hex");
  const addon = require(path.resolve(process.argv[2]));
  receiver = new addon.WindowsPresentationReceiver(nonce);
  let released = 0, checked = 0, producerExited = false;
  const expectedFrames = process.argv.includes("--decoded") ? 4 : 3;
  function finish() {
    if (!producerExited || checked !== expectedFrames || released !== expectedFrames) return;
    clearTimeout(timeout); receiver.close(); window.destroy();
    console.log(`Electron Windows GPU import: ${checked} native textures, pixel checks, and GPU-complete releases passed`);
    app.quit();
  }
  ipcMain.on("gpu-fixture-result", (_event, result) => {
    if (result.error) { fail(new Error(result.error)); return; }
    checked++;
    finish();
  });
  receiver.start((frame) => {
    assert.equal(frame.formatNamespace, "dxgi"); assert.equal(frame.surfacePixelFormat, 87);
    assert.equal(frame.zeroCpuReadback, true); assert.match(frame.adapterLuid, /^[0-9a-f]{16}$/);
    assert.equal(frame.color.primaries, 1); assert.equal(frame.color.transfer, 13);
    assert.equal(frame.color.matrix, 0); assert.equal(frame.color.fullRange, true);
    const imported = sharedTexture.importSharedTexture({ textureInfo: {
      codedSize: { width: frame.width, height: frame.height },
      handle: { ntHandle: frame.ntHandle }, pixelFormat: "bgra",
      colorSpace: { primaries: "bt709", transfer: "srgb", matrix: "rgb", range: "full" },
      timestamp: 0,
    }, allReferencesReleased: () => { released++; receiver.release(frame.frameToken); finish(); } });
    receiver.confirmImport(frame.frameToken);
    sharedTexture.sendSharedTexture({ frame: window.webContents.mainFrame, importedSharedTexture: imported }, { token: Number(frame.frameToken.split(":")[1]), decoded: expectedFrames === 4 })
      .finally(() => imported.release()).catch(fail);
  });
  producer = spawn(path.resolve(process.argv[3]), [], { windowsHide: true,
    env: { ...process.env, TUNGSTN_PRESENTATION_NONCE: nonce, TUNGSTN_PRESENTATION_PID: String(process.pid), TUNGSTN_PRESENTATION_PIPE: receiver.pipePath }, stdio: "inherit" });
  receiver.setExpectedPid(producer.pid);
  producer.on("error", fail);
  producer.on("exit", (code) => {
    assert.equal(code, 0); producerExited = true; finish();
  });
});
