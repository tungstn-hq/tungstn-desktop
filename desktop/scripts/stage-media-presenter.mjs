#!/usr/bin/env node

import {
  chmodSync,
  copyFileSync,
  existsSync,
  renameSync,
} from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { macCodesignIdentity } from "./macos-codesign-identity.mjs";

if (!["darwin", "linux", "win32"].includes(process.platform)) process.exit(0);

const release = process.argv.includes("--release");
const profile = release ? "release" : "debug";
const targetDirectory = join(import.meta.dirname, "../../target", profile);
const source = join(
  targetDirectory,
  process.platform === "darwin"
    ? "libtungstn_media_presenter_node.dylib"
    : process.platform === "win32" ? "tungstn_media_presenter_node.dll"
    : "libtungstn_media_presenter_node.so",
);
const destination = join(targetDirectory, "tungstn-media-presenter.node");
const staging = `${destination}.staging-${process.pid}`;

if (!existsSync(source)) {
  console.error(`missing native media presenter: ${source}`);
  process.exit(1);
}

copyFileSync(source, staging);
chmodSync(staging, 0o755);
if (process.platform === "darwin") {
  const identity = macCodesignIdentity({ release });
  const runtimeFlags = process.env.TUNGSTN_DISTRIBUTION_BUILD === "1" && identity === "-" ? [] : ["--options", "runtime"];
  const codesign = spawnSync(
    "codesign",
    [
      "--force",
      ...runtimeFlags,
      "--sign",
      identity,
      staging,
    ],
    { stdio: "inherit" },
  );
  if (codesign.error) throw codesign.error;
  if (codesign.status !== 0) process.exit(codesign.status ?? 1);
}
renameSync(staging, destination);
