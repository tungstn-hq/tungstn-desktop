// Build the desktop renderer first. Each scenario gets new Electron and SDK profiles.
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { rustBuildEnvironment } from "./macos-rust-build-env.mjs";

const desktop = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const electron = require("electron");
const scenarios = process.argv.slice(2);
const baseline = process.env.TUNGSTN_RAIL_BASELINE === "1";
if (!scenarios.length) {
  scenarios.push("warm", "contents", "cold", "500", "429", "offline", "switch");
  if (!baseline) scenarios.push("disconnected", "badges");
}

function testExecutable() {
  const build = spawnSync("cargo", ["test", "--locked", "-p", "tungstn-node", "--bin", "tungstn-node", "--no-run", "--message-format=json"], {
    cwd: resolve(desktop, ".."), env: rustBuildEnvironment(), encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"], maxBuffer: 32 * 1024 * 1024,
  });
  if (build.error) throw build.error;
  const messages = build.stdout.trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
  if (build.status !== 0) {
    for (const message of messages) if (message.message?.rendered) process.stderr.write(message.message.rendered);
    throw new Error("Could not build the native fixture");
  }
  const binary = messages.find(message => message.executable && message.target.name === "tungstn-node");
  if (!binary) throw new Error("Cargo did not report the node test executable");
  return binary.executable;
}

const binary = process.env.TUNGSTN_RAIL_TEST_BIN ?? testExecutable();
for (const scenario of scenarios) {
  const run = spawn(electron, ["scripts/qualify-space-rail.cjs"], {
    cwd: desktop, stdio: "inherit",
    env: { ...process.env, TUNGSTN_RAIL_SCENARIO: scenario, TUNGSTN_RAIL_TEST_BIN: binary },
  });
  const timeout = setTimeout(() => run.kill(), 150_000);
  try {
    const [code, signal] = await once(run, "exit");
    if (code !== 0) throw new Error(`Space rail ${scenario} failed (${signal ?? code})`);
  } finally {
    clearTimeout(timeout);
  }
}
