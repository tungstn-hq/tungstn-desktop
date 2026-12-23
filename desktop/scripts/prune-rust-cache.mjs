#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const workspaceRoot = resolve(scriptDirectory, "../..");
const cargoSweep = process.platform === "win32" ? "cargo-sweep.exe" : "cargo-sweep";
const optional = process.argv.includes("--optional");
const args = ["sweep"];

if (process.argv.includes("--dry-run")) {
  args.push("--dry-run");
}

args.push("--maxsize", "20GiB", workspaceRoot);

const result = spawnSync(cargoSweep, args, {
  cwd: workspaceRoot,
  stdio: "inherit",
  shell: false,
});

if (result.error) {
  if (result.error.code === "ENOENT") {
    if (optional) {
      console.warn(
        "Skipping Rust cache pruning because cargo-sweep 0.8.0 is not installed.\n" +
          "Install it with: cargo install --locked cargo-sweep --version 0.8.0",
      );
      process.exit(0);
    }
    console.error(
      "cargo-sweep 0.8.0 is required to enforce the Rust cache budget.\n" +
        "Install it with: cargo install --locked cargo-sweep --version 0.8.0",
    );
    process.exit(1);
  }
  throw result.error;
}

process.exit(result.status ?? 1);
