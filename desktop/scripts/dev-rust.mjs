#!/usr/bin/env node

import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { rustBuildEnvironment } from "./macos-rust-build-env.mjs";

const cargoBin = resolveCargoBin();
const workspaceRoot = resolve(import.meta.dirname, "../..");
const buildOnce = process.argv.includes("--build-once");
const postponeFirstBuild = process.argv.includes("--postpone");
const macosFfmpeg = process.platform === "darwin" && process.env.TUNGSTN_MACOS_ENCODER === "ffmpeg";
const codecFeatures = macosFfmpeg ? ["--features", "tungstn-video-worker/ffmpeg-videotoolbox"] : [];
runChecked(process.platform === "win32" ? "python" : "python3", ["desktop/scripts/stage-image-tools.py"]);

const doctor = spawnSync(cargoBin, ["xtask", "doctor"], {
  cwd: workspaceRoot,
  stdio: "inherit",
  shell: false,
});
if (doctor.error) {
  console.error(doctor.error);
  process.exit(1);
}
if (doctor.status !== 0) {
  process.exit(doctor.status ?? 1);
}

if (process.platform === "linux") {
  runChecked("python3", ["desktop/scripts/build-linux-ffmpeg.py"]);
  runChecked(process.execPath, ["desktop/scripts/build-linux-sharp-audit.mjs"]);
}
if (process.platform === "win32") {
  runChecked("python", ["desktop/scripts/build-windows-ffmpeg.py"]);
}
if (macosFfmpeg) runChecked("python3", ["desktop/scripts/build-macos-ffmpeg.py"]);

const buildPackageNames = [
  "tungstn-node",
  "tungstn-system-helper",
  "tungstn-video-worker",
  ...(["linux", "win32"].includes(process.platform) ? ["tungstn-video-decode-worker"] : []),
  ...(["darwin", "linux", "win32"].includes(process.platform) ? ["tungstn-media-presenter-node"] : []),
];
const buildPackages = buildPackageNames
  .map((packageName) => `-p ${packageName}`)
  .join(" ");
const command = [
  process.platform === "linux" ? "python3 desktop/scripts/build-linux-ffmpeg.py" : null,
  process.platform === "linux" ? "node desktop/scripts/build-linux-sharp-audit.mjs" : null,
  process.platform === "win32" ? "python desktop/scripts/build-windows-ffmpeg.py" : null,
  macosFfmpeg ? "python3 desktop/scripts/build-macos-ffmpeg.py" : null,
  `cargo build ${buildPackages} ${codecFeatures.join(" ")}`,
  process.platform === "linux" ? "node desktop/scripts/stage-linux-video.mjs" : null,
  process.platform === "darwin" ? "node desktop/scripts/stage-macos-video.mjs" : null,
  process.platform === "win32" ? "node desktop/scripts/stage-windows-video.mjs" : null,
  ["darwin", "linux", "win32"].includes(process.platform)
    ? "node desktop/scripts/stage-media-presenter.mjs"
    : null,
  process.platform === "darwin"
    ? "node desktop/scripts/sidecar-bundle.mjs"
    : null,
]
  .filter(Boolean)
  .join(" && ");

if (buildOnce) {
  runChecked(cargoBin, [
    "build",
    ...buildPackageNames.flatMap((packageName) => ["-p", packageName]),
    ...codecFeatures,
  ]);

  if (process.platform === "linux") runChecked(process.execPath, ["desktop/scripts/stage-linux-video.mjs"]);
  if (process.platform === "darwin") runChecked(process.execPath, ["desktop/scripts/stage-macos-video.mjs"]);
  if (process.platform === "win32") runChecked(process.execPath, ["desktop/scripts/stage-windows-video.mjs"]);
  if (["darwin", "linux", "win32"].includes(process.platform)) {
    runChecked(process.execPath, [join(import.meta.dirname, "stage-media-presenter.mjs")]);
  }
  if (process.platform === "darwin") {
    runChecked(process.execPath, [join(import.meta.dirname, "sidecar-bundle.mjs")]);
  }

  process.exit(0);
}

const watchPaths = [
  "Cargo.lock",
  "Cargo.toml",
  "crates",
  "patches/reqwest-0.13.5",
  "patches/livekit-0.13.0",
  "patches/libsqlite3-sys-0.40.0",
  "desktop/package.json",
  "desktop/scripts/stage-media-presenter.mjs",
];

if (process.platform === "linux") {
  watchPaths.push(
    "desktop/electron/native/linux-sharp-audit.c",
    "desktop/scripts/build-linux-ffmpeg.py",
    "desktop/scripts/build-linux-sharp-audit.mjs",
    "desktop/scripts/stage-linux-video.mjs",
  );
}

if (process.platform === "darwin") {
  watchPaths.push(
    "desktop/scripts/macos-codesign-identity.mjs",
    "desktop/scripts/macos-sidecar-bundle.mjs",
    "desktop/scripts/sidecar-bundle.mjs",
    "desktop/scripts/build-macos-ffmpeg.py",
    "desktop/scripts/stage-macos-video.mjs",
    "desktop/build/entitlements.mac.video-worker-dev.plist",
    "patches/ffmpeg-8.1.4-videotoolbox-encoder.patch",
  );
}

if (process.platform === "win32") {
  watchPaths.push(
    "desktop/scripts/build-windows-ffmpeg.py",
    "desktop/scripts/stage-windows-video.mjs",
  );
}

const child = spawn(
  cargoBin,
  [
    "watch",
    ...(postponeFirstBuild ? ["--postpone"] : []),
    "--workdir",
    "..",
    ...watchPaths.flatMap((watchPath) => ["--watch", watchPath]),
    "-s",
    command,
  ],
  {
    cwd: process.cwd(),
    env: rustBuildEnvironment(),
    stdio: "inherit",
    shell: false,
  },
);

child.on("error", (error) => {
  console.error(error);
  process.exit(1);
});

child.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 0);
});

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

function runChecked(commandName, args) {
  const result = spawnSync(commandName, args, {
    cwd: workspaceRoot,
    env: rustBuildEnvironment(),
    stdio: "inherit",
    shell: false,
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}
