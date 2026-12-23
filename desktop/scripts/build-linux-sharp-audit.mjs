#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

if (process.platform !== "linux") process.exit(0);

const release = process.argv.includes("--release");
const force = process.argv.includes("--force");
const profile = release ? "release" : "debug";
const workspaceRoot = resolve(import.meta.dirname, "../..");
const source = join(workspaceRoot, "desktop/electron/native/linux-sharp-audit.c");
const scriptPath = join(workspaceRoot, "desktop/scripts/build-linux-sharp-audit.mjs");
const destination = join(workspaceRoot, "target", profile, "tungstn-sharp-audit.so");

if (!existsSync(source)) {
  console.error(`Missing Linux sharp audit source: ${source}`);
  process.exit(1);
}

if (!force && isUpToDate(destination, [source, scriptPath])) {
  process.exit(0);
}

const compiler = resolveCompiler();
if (!compiler) {
  console.error("No C compiler (CC, cc, gcc, or clang) found to build tungstn-sharp-audit.so");
  process.exit(1);
}

mkdirSync(dirname(destination), { recursive: true });
const staging = `${destination}.staging-${process.pid}`;
try {
  const result = spawnSync(
    compiler,
    [
      "-shared",
      "-fPIC",
      "-O2",
      "-std=c11",
      "-Wall",
      "-Wextra",
      "-Werror",
      "-fvisibility=hidden",
      "-Wl,--no-undefined",
      "-Wl,-z,relro",
      "-Wl,-z,now",
      "-Wl,-z,noexecstack",
      "-o",
      staging,
      source,
    ],
    {
      cwd: workspaceRoot,
      stdio: "inherit",
      shell: false,
    },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    rmSync(staging, { force: true });
    process.exit(result.status ?? 1);
  }
  chmodSync(staging, 0o755);
  renameSync(staging, destination);
} catch (error) {
  rmSync(staging, { force: true });
  throw error;
}

function isUpToDate(targetPath, inputPaths) {
  if (!existsSync(targetPath)) return false;
  const targetMtime = statSync(targetPath).mtimeMs;
  return inputPaths.every((inputPath) => statSync(inputPath).mtimeMs <= targetMtime);
}

function resolveCompiler() {
  const candidates = [process.env.CC, "cc", "gcc", "clang"].filter(Boolean);
  for (const candidate of candidates) {
    const check = spawnSync(candidate, ["--version"], {
      stdio: "ignore",
      shell: false,
    });
    if (!check.error && check.status === 0) return candidate;
  }
  return null;
}
