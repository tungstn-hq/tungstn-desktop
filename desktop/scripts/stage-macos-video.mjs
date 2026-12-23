#!/usr/bin/env node
// Private FFmpeg dependencies travel only with the isolated capture worker.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(import.meta.dirname, "../..");
const source = resolve(process.env.TUNGSTN_MACOS_FFMPEG_PREFIX ?? resolve(root, "target/native-video-ffmpeg-macos"));
const digest = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");

export function usesMacosFfmpeg(binary) {
  const libraries = execFileSync("otool", ["-L", binary], { encoding: "utf8" });
  return /^\s+\S*libavcodec\.\d+\.dylib\s/m.test(libraries);
}

export function stageMacosFfmpeg(runtimeDirectory, sourceDirectory = runtimeDirectory) {
  const manifest = JSON.parse(readFileSync(resolve(source, "build-manifest.json"), "utf8"));
  if (manifest.ffmpeg !== "8.1.4" || manifest.videotoolbox_encoder_contract !== 1
    || !manifest.configure.includes("--disable-nonfree")
    || manifest.configure.includes("--enable-nonfree")
    || !manifest.configure.includes("--enable-encoder=h264_videotoolbox")) {
    throw new Error("Unreviewed macOS FFmpeg configuration");
  }
  for (const [, filename, expected] of manifest.inputs) {
    if (digest(resolve(source, "sources", filename)) !== expected) throw new Error(`Source checksum mismatch: ${filename}`);
  }
  for (const [path, expected] of manifest.patches) {
    if (digest(resolve(root, path)) !== expected || digest(resolve(source, "sources", path)) !== expected) {
      throw new Error(`FFmpeg patch mismatch: ${path}`);
    }
  }
  const recipe = "build-macos-ffmpeg.py";
  if (digest(resolve(root, "desktop/scripts", recipe)) !== manifest.recipe_sha256
    || digest(resolve(source, "sources", recipe)) !== manifest.recipe_sha256) {
    throw new Error("Rebuild macOS FFmpeg after changing its recipe");
  }
  for (const name of readdirSync(resolve(source, "lib"))) {
    if (name.endsWith(".dylib") && !/^libav(codec|util)(\.\d+)*\.dylib$/.test(name)) {
      throw new Error(`Unexpected private library: ${name}`);
    }
  }
  const evidence = ["sources", "COPYING.GPLv3", "LICENSE.md", "build-manifest.json", "ffmpeg-config.mak", "ffmpeg-config.h", "ffmpeg-components.h"];
  for (const item of ["lib", ...evidence]) {
    if (!existsSync(resolve(source, item))) throw new Error(`Missing macOS FFmpeg input: ${item}`);
  }
  if (resolve(runtimeDirectory) === resolve(sourceDirectory)) {
    snapshot(runtimeDirectory, ["lib", ...evidence]);
  } else {
    snapshot(runtimeDirectory, ["lib"]);
    snapshot(sourceDirectory, evidence);
  }
}

function snapshot(destination, inputs) {
  mkdirSync(dirname(destination), { recursive: true });
  const temporary = mkdtempSync(resolve(dirname(destination), ".native-video-ffmpeg-"));
  const next = resolve(temporary, "next");
  const previous = resolve(temporary, "previous");
  try {
    mkdirSync(next);
    for (const input of inputs) {
      if (input === "lib") {
        // Frameworks contains signed runtime code only. pkg-config build files
        // are regenerated from the supplied sources, not copied beside dylibs.
        mkdirSync(resolve(next, "lib"));
        for (const library of readdirSync(resolve(source, "lib"))) {
          if (library.endsWith(".dylib")) {
            cpSync(resolve(source, "lib", library), resolve(next, "lib", library), { verbatimSymlinks: true });
          }
        }
      } else {
        cpSync(resolve(source, input), resolve(next, input), { recursive: true, verbatimSymlinks: true });
      }
    }
    if (existsSync(destination)) renameSync(destination, previous);
    try { renameSync(next, destination); }
    catch (error) {
      if (existsSync(previous)) renameSync(previous, destination);
      throw error;
    }
  } finally { rmSync(temporary, { recursive: true, force: true }); }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  if (process.platform !== "darwin") process.exit(0);
  const profile = process.argv.includes("--release") ? "release" : "debug";
  const directory = resolve(root, "target", profile);
  const worker = resolve(directory, "tungstn-video-worker");
  if (usesMacosFfmpeg(worker)) {
    stageMacosFfmpeg(resolve(directory, "native-video-ffmpeg"));
    console.info(`Staged private FFmpeg dependencies for ${basename(worker)}.`);
  }
}
