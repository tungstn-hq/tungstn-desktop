#!/usr/bin/env node

import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import net from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { rustBuildEnvironment } from "./macos-rust-build-env.mjs";
import { usesMacosFfmpeg } from "./stage-macos-video.mjs";

const require = createRequire(import.meta.url);
const electronCli = require.resolve("electron/cli");
const scriptDir = dirname(fileURLToPath(import.meta.url));
const workspaceRoot = resolve(scriptDir, "../..");
const macosFfmpeg = process.platform === "darwin" && process.env.TUNGSTN_MACOS_ENCODER === "ffmpeg";
const sidecarBinary = join(
  workspaceRoot,
  "target",
  "debug",
  process.platform === "win32" ? "tungstn-node.exe" : "tungstn-node",
);
const shortcutHelperBinary = join(
  workspaceRoot,
  "target",
  "debug",
  process.platform === "win32"
    ? "tungstn-system-helper.exe"
    : "tungstn-system-helper",
);
const videoWorkerBinary = join(
  workspaceRoot,
  "target",
  "debug",
  process.platform === "win32"
    ? "tungstn-video-worker.exe"
    : "tungstn-video-worker",
);
const mediaPresenterAddon = join(
  workspaceRoot,
  "target",
  "debug",
  "tungstn-media-presenter.node",
);
if (process.platform === "linux") {
  const sharpAudit = spawnSync(process.execPath, [join(scriptDir, "build-linux-sharp-audit.mjs")], {
    cwd: workspaceRoot,
    stdio: "inherit",
  });
  if (sharpAudit.error) throw sharpAudit.error;
  if (sharpAudit.status !== 0) process.exit(sharpAudit.status ?? 1);
}

if (
  !existsSync(sidecarBinary) ||
  !existsSync(shortcutHelperBinary) ||
  !existsSync(videoWorkerBinary) ||
  (macosFfmpeg && existsSync(videoWorkerBinary) && !usesMacosFfmpeg(videoWorkerBinary)) ||
  (["linux", "win32"].includes(process.platform) && !existsSync(join(workspaceRoot, "target/debug", process.platform === "win32" ? "tungstn-video-decode-worker.exe" : "tungstn-video-decode-worker"))) ||
  (["darwin", "linux", "win32"].includes(process.platform) && !existsSync(mediaPresenterAddon))
) {
  if (process.platform === "linux") {
    const ffmpeg = spawnSync("python3", ["desktop/scripts/build-linux-ffmpeg.py"], { cwd: workspaceRoot, stdio: "inherit" });
    if (ffmpeg.error) throw ffmpeg.error;
    if (ffmpeg.status !== 0) process.exit(ffmpeg.status ?? 1);
  }
  if (macosFfmpeg) {
    const ffmpeg = spawnSync("python3", ["desktop/scripts/build-macos-ffmpeg.py"], { cwd: workspaceRoot, stdio: "inherit" });
    if (ffmpeg.error) throw ffmpeg.error;
    if (ffmpeg.status !== 0) process.exit(ffmpeg.status ?? 1);
  }
  const cargoBin = resolveCargoBin();
  const build = spawnSync(
    cargoBin,
    [
      "build",
      "-p",
      "tungstn-node",
      "-p",
      "tungstn-system-helper",
      "-p",
      "tungstn-video-worker",
      ...(macosFfmpeg ? ["--features", "tungstn-video-worker/ffmpeg-videotoolbox"] : []),
      ...(["linux", "win32"].includes(process.platform) ? ["-p", "tungstn-video-decode-worker"] : []),
      ...(["darwin", "linux", "win32"].includes(process.platform)
        ? ["-p", "tungstn-media-presenter-node"]
        : []),
    ],
    {
      cwd: workspaceRoot,
      env: rustBuildEnvironment(),
      stdio: "inherit",
    },
  );
  if (build.error) {
    throw build.error;
  }
  if (build.status !== 0) {
    process.exit(build.status ?? 1);
  }
  if (process.platform === "linux") {
    const stage = spawnSync(process.execPath, [join(scriptDir, "stage-linux-video.mjs")], { cwd: workspaceRoot, stdio: "inherit" });
    if (stage.error) throw stage.error;
    if (stage.status !== 0) process.exit(stage.status ?? 1);
  }
  if (process.platform === "darwin") {
    const stage = spawnSync(process.execPath, [join(scriptDir, "stage-macos-video.mjs")], { cwd: workspaceRoot, stdio: "inherit" });
    if (stage.error) throw stage.error;
    if (stage.status !== 0) process.exit(stage.status ?? 1);
  }
  if (["darwin", "linux", "win32"].includes(process.platform)) {
    const stage = spawnSync(
      process.execPath,
      [join(scriptDir, "stage-media-presenter.mjs")],
      { cwd: workspaceRoot, stdio: "inherit" },
    );
    if (stage.error) throw stage.error;
    if (stage.status !== 0) process.exit(stage.status ?? 1);
  }
}

const requestedDebugPort = Number(process.env.TUNGSTN_ELECTRON_DEBUG_PORT ?? 9222);
const debugPort = await findAvailablePort(requestedDebugPort, "127.0.0.1");
if (debugPort !== requestedDebugPort) {
  console.warn(
    `[electron-dev] Remote debugging port ${requestedDebugPort} is busy; using ${debugPort}.`,
  );
}

const enableMacDebugLanRelay =
  process.platform === "darwin" &&
  (process.env.TUNGSTN_ELECTRON_DEBUG_LAN_RELAY === "1" ||
    Boolean(process.env.TUNGSTN_ELECTRON_DEBUG_LAN_PORT));
const debugRelay = enableMacDebugLanRelay
  ? await startMacDebugRelay(debugPort)
  : null;

const child = spawn(
  process.execPath,
  [electronCli, `--remote-debugging-port=${debugPort}`, "."],
  {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NODE_ENV: "development",
    },
    stdio: "inherit",
    shell: false,
  },
);

child.on("error", (error) => {
  debugRelay?.close();
  console.error(error);
  process.exit(1);
});

child.on("exit", (code, signal) => {
  debugRelay?.close();
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 0);
});

function findAvailablePort(startPort, address) {
  return new Promise((resolvePort) => {
    const tryPort = (port) => {
      const server = net.createServer();
      server.unref();
      server.once("error", () => tryPort(port + 1));
      server.listen(port, address, () => {
        server.close(() => resolvePort(port));
      });
    };
    tryPort(startPort);
  });
}

async function startMacDebugRelay(targetPort) {
  const requestedRelayPort = Number(
    process.env.TUNGSTN_ELECTRON_DEBUG_LAN_PORT ?? 9223,
  );
  const relayPort = await findAvailablePort(requestedRelayPort, "0.0.0.0");
  const server = net.createServer((client) => {
    const upstream = net.createConnection({
      host: "127.0.0.1",
      port: targetPort,
    });
    client.on("error", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
    client.pipe(upstream).pipe(client);
  });
  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(relayPort, "0.0.0.0", () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });
  console.warn(
    `[electron-dev] macOS DevTools LAN relay listening on 0.0.0.0:${relayPort}; this unauthenticated development endpoint grants full app control.`,
  );
  return server;
}

function resolveCargoBin() {
  if (process.platform !== "win32") return "cargo";
  const cargoHome = process.env.CARGO_HOME;
  const homeCargo = cargoHome
    ? join(cargoHome, "bin", "cargo.exe")
    : process.env.USERPROFILE
      ? join(process.env.USERPROFILE, ".cargo", "bin", "cargo.exe")
      : null;
  return homeCargo && existsSync(homeCargo) ? homeCargo : "cargo.exe";
}
