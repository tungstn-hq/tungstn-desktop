#!/usr/bin/env node
// The isolated worker resolves only these private libraries through its $ORIGIN runpath.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";

if (process.platform !== "linux") process.exit(0);
const root = resolve(import.meta.dirname, "../..");
const profile = process.argv.includes("--release") ? "release" : "debug";
const source = resolve(root, "target/native-video-ffmpeg");
const destination = resolve(root, "target", profile, "native-video-ffmpeg");
const manifest = JSON.parse(readFileSync(resolve(source, "build-manifest.json"), "utf8"));
if (manifest.ffmpeg !== "8.1.4" || manifest.cuda_drm_contract !== 1 || manifest.configure.includes("--enable-nonfree")) {
  throw new Error("Unreviewed FFmpeg build configuration");
}
const inputs = ["lib", "sources", "notices", "COPYING.GPLv3", "nv-codec-headers-README", "build-manifest.json", "ffmpeg-config.mak", "ffmpeg-config.h"];
for (const name of inputs) {
  if (!existsSync(resolve(source, name))) throw new Error(`Missing native video release input: ${name}`);
}
// Build a fresh snapshot so repeat staging cannot retain stale libraries or sources.
// Keep the previous usable runtime until the complete replacement has been copied.
mkdirSync(dirname(destination), { recursive: true });
const temporary = mkdtempSync(resolve(dirname(destination), ".native-video-ffmpeg-"));
const staged = resolve(temporary, "next");
const previous = resolve(temporary, "previous");
try {
  mkdirSync(staged);
  for (const name of inputs) {
    cpSync(resolve(source, name), resolve(staged, name), { recursive: true, verbatimSymlinks: true });
  }
  if (existsSync(destination)) renameSync(destination, previous);
  try {
    renameSync(staged, destination);
  } catch (error) {
    if (existsSync(previous)) renameSync(previous, destination);
    throw error;
  }
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
