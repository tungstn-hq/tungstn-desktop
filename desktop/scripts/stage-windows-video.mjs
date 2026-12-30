#!/usr/bin/env node
// The isolated Windows decode worker loads only these private DLLs from native-video-ffmpeg/bin.
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { dirname, resolve } from "node:path";

if (process.platform !== "win32") process.exit(0);
const root = resolve(import.meta.dirname, "../..");
const profile = process.argv.includes("--release") ? "release" : "debug";
const source = resolve(
  process.env.TUNGSTN_WINDOWS_FFMPEG_PREFIX ?? resolve(root, "target/native-video-ffmpeg-windows"),
);
const destination = resolve(root, "target", profile, "native-video-ffmpeg");
const manifest = JSON.parse(readFileSync(resolve(source, "build-manifest.json"), "utf8"));
if (
  manifest.ffmpeg !== "8.1.4" ||
  manifest.d3d11va_decoder_contract !== 1 ||
  !Array.isArray(manifest.configure) ||
  !manifest.configure.includes("--enable-gpl") ||
  !manifest.configure.includes("--enable-version3") ||
  !manifest.configure.includes("--disable-nonfree") ||
  manifest.configure.includes("--enable-nonfree") ||
  !Array.isArray(manifest.dlls) ||
  manifest.dlls.length < 2
) {
  throw new Error("Unreviewed Windows FFmpeg build configuration");
}
let hasAvcodec = false;
let hasAvutil = false;
for (const dll of manifest.dlls) {
  if (typeof dll !== "string" || !/^av(codec|util)-\d+\.dll$/i.test(dll)) {
    throw new Error(`Unexpected Windows FFmpeg DLL in manifest: ${dll}`);
  }
  if (/^avcodec-\d+\.dll$/i.test(dll)) hasAvcodec = true;
  if (/^avutil-\d+\.dll$/i.test(dll)) hasAvutil = true;
  const dllPath = resolve(source, "bin", dll);
  if (!existsSync(dllPath) || !statSync(dllPath).isFile() || statSync(dllPath).size === 0) {
    throw new Error(`Missing or empty Windows FFmpeg runtime DLL: ${dll}`);
  }
}
if (!hasAvcodec || !hasAvutil) {
  throw new Error(`Windows FFmpeg manifest must declare avcodec-*.dll and avutil-*.dll: ${manifest.dlls.join(", ")}`);
}
const expectedDlls = new Set(manifest.dlls.map((name) => name.toLowerCase()));
for (const entry of readdirSync(resolve(source, "bin"))) {
  if (!expectedDlls.has(entry.toLowerCase())) {
    throw new Error(`Unexpected file in Windows FFmpeg bin directory: ${entry}`);
  }
}
const inputs = [
  "bin",
  "sources",
  "COPYING.GPLv3",
  "LICENSE.md",
  "build-manifest.json",
  "ffmpeg-config.mak",
  "ffmpeg-config.h",
];
for (const name of inputs) {
  if (!existsSync(resolve(source, name))) {
    throw new Error(`Missing native video release input: ${name}`);
  }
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
  rmSync(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
