#!/usr/bin/env node

import { existsSync, readdirSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { macCodesignIdentity } from "./macos-codesign-identity.mjs";
import releaseContract from "../shared/desktop-release.cjs";

const require = createRequire(import.meta.url);

const AD_HOC_STRIPPED_SIGNING_ENV_VARS = [
  "CSC_LINK",
  "CSC_KEY_PASSWORD",
  "CSC_INSTALLER_LINK",
  "CSC_INSTALLER_KEY_PASSWORD",
  "CSC_NAME",
  "CSC_KEYCHAIN",
  "APPLE_ID",
  "APPLE_APP_SPECIFIC_PASSWORD",
  "APPLE_API_KEY",
  "APPLE_API_KEY_ID",
  "APPLE_API_ISSUER",
  "APPLE_KEYCHAIN",
  "APPLE_KEYCHAIN_PROFILE",
];

const WINDOWS_ED25519_STRIPPED_SIGNING_ENV_VARS = [
  "WIN_CSC_LINK",
  "WIN_CSC_KEY_PASSWORD",
  "CSC_LINK",
  "CSC_KEY_PASSWORD",
  "CSC_NAME",
  "CSC_KEYCHAIN",
];

function findBuiltMacApps(scriptDir) {
  const distDir = join(scriptDir, "..", "dist");
  if (!existsSync(distDir)) return [];

  const appPaths = [];
  for (const entry of readdirSync(distDir)) {
    const entryPath = join(distDir, entry);
    if (entry.endsWith(".app") && statSync(entryPath).isDirectory()) {
      appPaths.push(entryPath);
      continue;
    }

    if (!entry.startsWith("mac") || !statSync(entryPath).isDirectory()) {
      continue;
    }

    for (const child of readdirSync(entryPath)) {
      if (!child.endsWith(".app")) continue;
      const appPath = join(entryPath, child);
      if (statSync(appPath).isDirectory()) {
        appPaths.push(appPath);
      }
    }
  }

  return appPaths;
}

function verifyBuiltMacApps(scriptDir) {
  const appPaths = findBuiltMacApps(scriptDir);
  if (appPaths.length === 0) {
    console.error("error: no built macOS .app bundle found in desktop/dist");
    process.exit(1);
  }

  for (const appPath of appPaths) {
    const verify = spawnSync(
      "codesign",
      ["--verify", "--strict", "--verbose=2", appPath],
      { stdio: "inherit" },
    );
    if (verify.error) {
      throw verify.error;
    }
    if (verify.status !== 0) {
      process.exit(verify.status ?? 1);
    }
  }
}

export function prepareElectronBuilderRun({
  rawArgs,
  scriptDir,
  platform = process.platform,
  env = process.env,
  resolveIdentity = macCodesignIdentity,
}) {
  const args = [...rawArgs];
  if (args[0] === "--") {
    args.shift();
  }

  const distribution = env.TUNGSTN_DISTRIBUTION_BUILD === "1";
  const hasExplicitConfig = args.some(
    (arg) => arg === "--config" || arg === "-c" || arg.startsWith("--config="),
  );
  if (distribution) {
    args.push("--config", join(scriptDir, "desktop-release-config.cjs"));
  } else if (!hasExplicitConfig) {
    args.push("--config", join(scriptDir, "desktop-local-config.cjs"));
  }

  const childEnv = { ...env };
  if (platform === "darwin") {
    const identity = resolveIdentity({ env });
    args.push(`-c.mac.identity=${identity.replace(/^Developer ID Application: /, "")}`);
    // electron-builder skips all macOS signing on pull requests unless
    // CSC_FOR_PULL_REQUEST=true is set, leaving the fuse-modified Electron app
    // with an invalid signature. Enable it only for non-distribution ad-hoc
    // ("-") builds, and strip certificate/notarization env vars for every
    // ad-hoc build so signing secrets or keychain identities cannot leak in.
    if (identity === "-") {
      if (!distribution) {
        childEnv.CSC_FOR_PULL_REQUEST = "true";
      }
      for (const key of AD_HOC_STRIPPED_SIGNING_ENV_VARS) {
        delete childEnv[key];
      }
    }
  } else if (platform === "win32" && distribution) {
    if (releaseContract.readWindowsSigningMode(env.TUNGSTN_WINDOWS_SIGNING_MODE) === "ed25519") {
      for (const key of WINDOWS_ED25519_STRIPPED_SIGNING_ENV_VARS) {
        delete childEnv[key];
      }
    }
  }

  return { args, env: childEnv };
}

function main() {
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const { args, env } = prepareElectronBuilderRun({
    rawArgs: process.argv.slice(2),
    scriptDir,
  });

  const electronBuilderCli = require.resolve("electron-builder/cli");
  const result = spawnSync(process.execPath, [electronBuilderCli, ...args], {
    stdio: "inherit",
    env,
  });

  if (result.error) {
    throw result.error;
  }

  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }

  if (process.platform === "darwin") {
    verifyBuiltMacApps(scriptDir);
  }

  process.exit(0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
