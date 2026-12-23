// Explicit local hardware encoder -> WebCodecs decoder qualification, no screen/room capture.
const { app, BrowserWindow, ipcMain, protocol } = require("electron");
const { execFileSync } = require("node:child_process");
const path = require("node:path");
let window;
protocol.registerSchemesAsPrivileged([{ scheme: "tungstn-codec-fixture", privileges: { standard: true, secure: true } }]);
const timer = setTimeout(() => fail(new Error("Codec fixture timed out")), 25_000);
function fail(error) { console.error(error); clearTimeout(timer); app.exit(1); }
process.on("uncaughtException", fail);
process.on("unhandledRejection", fail);
app.whenReady().then(async () => {
  protocol.handle("tungstn-codec-fixture", () => new Response("<html><body>Native codec fixture</body></html>", { headers: { "content-type": "text/html" } }));
  const fixture = JSON.parse(execFileSync(path.resolve(process.argv[2]), process.argv.includes("--av1") ? ["--av1"] : [],
    { windowsHide: true, encoding: "utf8", maxBuffer: 8 * 1024 * 1024, timeout: 15_000 }));
  const ready = new Promise((resolve) => ipcMain.once("codec-fixture-ready", resolve));
  window = new BrowserWindow({ show: false, webPreferences: { contextIsolation: true, sandbox: true,
    backgroundThrottling: false, preload: path.join(__dirname, "windows-codec-preload.cjs") } });
  ipcMain.once("codec-fixture-result", (_event, result) => {
    if (result.error) { fail(new Error(result.error)); return; }
    clearTimeout(timer);
    console.log(`Windows ${fixture.codec}: ${result.count} hardware-encoded units decoded; timestamps, dimensions and pixels passed`);
    window.destroy(); app.quit();
  });
  await window.loadURL("tungstn-codec-fixture://test/index.html");
  await ready;
  window.webContents.send("codec-fixture-input", fixture);
});
