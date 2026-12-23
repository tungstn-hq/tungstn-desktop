#!/usr/bin/env node

import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const electronCli = require.resolve("electron/cli");
const scriptDir = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(scriptDir, "..");
const smokeEntry = join(scriptDir, "startup-smoke-electron.cjs");
const userDataPath = await mkdtemp(join(tmpdir(), "tungstn-startup-smoke-"));
const timeoutMs = 35_000;

let output = "";
let timeout;

try {
  const child = spawn(process.execPath, [electronCli, smokeEntry], {
    cwd: desktopRoot,
    env: {
      ...process.env,
      TUNGSTN_SMOKE_USER_DATA: userDataPath,
    },
    stdio: ["ignore", "pipe", "pipe"],
    shell: false,
  });

  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    output += chunk;
    process.stdout.write(chunk);
  });
  child.stderr.on("data", (chunk) => {
    output += chunk;
    process.stderr.write(chunk);
  });

  const exit = await new Promise((resolveExit, reject) => {
    timeout = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error(`Production renderer startup timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.once("error", reject);
    child.once("exit", (code, signal) => resolveExit({ code, signal }));
  });

  if (
    exit.code !== 0 ||
    exit.signal ||
    !output.includes("[startup-smoke] renderer-ready") ||
    !output.includes("[startup-smoke] renderer-stable") ||
    !output.includes("[startup-smoke] session-restore-retry") ||
    !output.includes("[startup-smoke] soundboard-audio-ipc-and-cors-lockdown") ||
    !output.includes("[startup-smoke] navigation-and-drafts") ||
    !output.includes("[startup-smoke] qr-document-ownership") ||
    !output.includes("[startup-smoke] qr-code-transport-and-production-gate") ||
    !output.includes("[startup-smoke] qr-current-account-continuation") ||
    !output.includes("[startup-smoke] qr-renderer-review") ||
    (process.platform === "darwin" && !output.includes("[startup-smoke] qr-macos-window-restore")) ||
    !output.includes("[startup-smoke] qr-shutdown-dialog") ||
    output.includes("No handler registered") ||
    output.includes("[renderer-startup]")
  ) {
    throw new Error(
      `Production renderer startup failed (code=${exit.code}, signal=${exit.signal ?? "none"})`,
    );
  }

  console.log("[startup-smoke] passed");
} finally {
  clearTimeout(timeout);
  await rm(userDataPath, { recursive: true, force: true });
}
