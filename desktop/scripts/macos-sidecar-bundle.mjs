#!/usr/bin/env node

import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { macCodesignIdentity } from "./macos-codesign-identity.mjs";
import { stageMacosFfmpeg, usesMacosFfmpeg } from "./stage-macos-video.mjs";

if (process.platform !== "darwin") {
  process.exit(0);
}

const release = process.argv.includes("--release");
const resolvedMacCodesignIdentity = macCodesignIdentity({ release });
const profile = release ? "release" : "debug";
// Match the Electron app signing identity. Set
// TUNGSTN_MAC_CODESIGN_IDENTITY=- to intentionally use an ad-hoc signature.
const signingIdentity = resolvedMacCodesignIdentity;
const adhocDistribution = process.env.TUNGSTN_DISTRIBUTION_BUILD === "1" && signingIdentity === "-";
const runtimeFlags = adhocDistribution ? [] : ["--options", "runtime"];
const workspaceRoot = join(import.meta.dirname, "../..");
const packageJsonPath = join(import.meta.dirname, "../package.json");
const packageJson = JSON.parse(readFileSync(packageJsonPath, "utf8"));
const macExtendInfo =
  packageJson.build?.mac?.extendInfo && typeof packageJson.build.mac.extendInfo === "object"
    ? packageJson.build.mac.extendInfo
    : {};
const audioCaptureUsageDescription =
  typeof macExtendInfo.NSAudioCaptureUsageDescription === "string" &&
  macExtendInfo.NSAudioCaptureUsageDescription.trim()
    ? macExtendInfo.NSAudioCaptureUsageDescription
    : "Tungstn captures source audio when you include audio while sharing your screen.";
const microphoneUsageDescription =
  typeof macExtendInfo.NSMicrophoneUsageDescription === "string" &&
  macExtendInfo.NSMicrophoneUsageDescription.trim()
    ? macExtendInfo.NSMicrophoneUsageDescription
    : "Tungstn uses the microphone when you join a voice room.";
const inputMonitoringUsageDescription =
  typeof macExtendInfo.NSInputMonitoringUsageDescription === "string" &&
  macExtendInfo.NSInputMonitoringUsageDescription.trim()
    ? macExtendInfo.NSInputMonitoringUsageDescription
    : "Tungstn uses Input Monitoring to detect configured global keyboard and mouse shortcuts while the app is in the background.";
const inheritEntitlementsPath = join(
  import.meta.dirname,
  "../build/entitlements.mac.inherit.plist",
);
const devVideoWorkerEntitlementsPath = join(
  import.meta.dirname,
  "../build/entitlements.mac.video-worker-dev.plist",
);
const forbiddenReleaseEntitlements = [
  "com.apple.security.cs.disable-library-validation",
  "com.apple.security.cs.allow-unsigned-executable-memory",
];
const appVersion =
  typeof packageJson.version === "string" ? packageJson.version : "0.0.0";
const bundleVersion = appVersion.match(/^\d+(?:\.\d+){0,2}/)?.[0] ?? "0.0.0";
const targetDir = join(workspaceRoot, "target", profile);
// Permit static packaging/signing checks without replacing the running client.
const bundleTargetDir = resolve(process.env.TUNGSTN_MACOS_BUNDLE_DIRECTORY ?? targetDir);
const iconPath = join(import.meta.dirname, "../assets/icons/icon.icns");
const readyMarker = join(
  bundleTargetDir,
  release
    ? ".tungstn-node-bundle.ready"
    : ".tungstn-node-dev-bundle.ready",
);

const apps = [
  {
    bundleName: release ? "Tungstn Node.app" : "Tungstn Node Dev.app",
    bundleId: release
      ? "chat.tungstn.desktop.node"
      : "chat.tungstn.desktop.node.dev",
    displayName: release ? "Tungstn Node" : "Tungstn Node Dev",
    binaryName: "tungstn-node",
    nestedBinaries: ["tungstn-video-worker"],
    audioCapture: true,
    inputMonitoring: false,
  },
  {
    bundleName: release
      ? "Tungstn System Helper.app"
      : "Tungstn System Helper Dev.app",
    bundleId: release
      ? "chat.tungstn.desktop.system-helper"
      : "chat.tungstn.desktop.system-helper.dev",
    displayName: release
      ? "Tungstn System Helper"
      : "Tungstn System Helper Dev",
    binaryName: "tungstn-system-helper",
    nestedBinaries: [],
    audioCapture: false,
    inputMonitoring: true,
  },
];

for (const app of apps) {
  for (const binaryName of [app.binaryName, ...app.nestedBinaries]) {
    const sourceBinary = join(targetDir, binaryName);
    if (existsSync(sourceBinary)) continue;
    const buildCommand = "cargo build -p tungstn-node -p tungstn-system-helper -p tungstn-video-worker"
      + (release ? " --release --locked" : " --locked");
    console.error(
      `missing macOS sidecar binary: ${sourceBinary}\nRun: ${buildCommand}`,
    );
    process.exit(1);
  }
}

for (const app of apps) {
  bundleApp(app);
}

writeFileSync(readyMarker, `${Date.now()}\n`);
const now = new Date();
utimesSync(readyMarker, now, now);

function escapeXml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function readEntitlementsPlist(plistPath) {
  const result = spawnSync("plutil", ["-convert", "json", "-o", "-", plistPath], {
    encoding: "utf8",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`failed to parse entitlements plist ${plistPath}: ${result.stderr}`);
  }
  const parsed = JSON.parse(result.stdout);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`entitlements plist must be a dictionary: ${plistPath}`);
  }
  return parsed;
}

function formatBooleanEntitlementsPlist(entitlements) {
  const entries = Object.entries(entitlements)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => {
      if (typeof value !== "boolean") {
        throw new Error(`unsupported non-boolean entitlement value for ${key}`);
      }
      return `  <key>${escapeXml(key)}</key>\n  <${value ? "true" : "false"}/>`;
    })
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
${entries}
</dict>
</plist>
`;
}

function assertSafeReleaseEntitlements(entitlements, sourceLabel) {
  if (!release) return;
  for (const key of forbiddenReleaseEntitlements) {
    if (entitlements[key]) {
      throw new Error(`forbidden release macOS entitlement ${key} in ${sourceLabel}`);
    }
  }
}

function withEntitlementsPath(entitlementPaths, callback) {
  if (entitlementPaths.length === 0) {
    return callback(null);
  }
  if (entitlementPaths.length === 1) {
    if (release) {
      assertSafeReleaseEntitlements(
        readEntitlementsPlist(entitlementPaths[0]),
        entitlementPaths[0],
      );
    }
    return callback(entitlementPaths[0]);
  }
  const merged = {};
  for (const plistPath of entitlementPaths) {
    Object.assign(merged, readEntitlementsPlist(plistPath));
  }
  assertSafeReleaseEntitlements(merged, entitlementPaths.join(", "));
  const tempDir = mkdtempSync(join(tmpdir(), "tungstn-entitlements-"));
  const mergedPath = join(tempDir, "entitlements.plist");
  try {
    writeFileSync(mergedPath, formatBooleanEntitlementsPlist(merged));
    return callback(mergedPath);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

function codesignTarget(targetPath, entitlementPaths = []) {
  withEntitlementsPath(entitlementPaths, (entitlementsPath) => {
    const args = [
      "--force",
      ...runtimeFlags,
      "--sign",
      signingIdentity,
      ...(entitlementsPath ? ["--entitlements", entitlementsPath] : []),
      targetPath,
    ];
    const result = spawnSync("codesign", args, { stdio: "inherit" });
    if (result.error) {
      throw result.error;
    }
    if (result.status !== 0) {
      process.exit(result.status ?? 1);
    }
  });
}

function bundleApp(app) {
  const sourceBinary = join(targetDir, app.binaryName);
  const bundleRoot = join(bundleTargetDir, app.bundleName);
  const stagingBundleRoot = join(
    bundleTargetDir,
    `.${app.bundleName}.staging-${process.pid}`,
  );
  const previousBundleRoot = join(
    bundleTargetDir,
    `.${app.bundleName}.previous-${process.pid}`,
  );
  const contents = join(stagingBundleRoot, "Contents");
  const macos = join(contents, "MacOS");
  const resources = join(contents, "Resources");
  const bundledBinary = join(macos, app.binaryName);

  rmSync(stagingBundleRoot, { recursive: true, force: true });
  rmSync(previousBundleRoot, { recursive: true, force: true });
  mkdirSync(macos, { recursive: true });
  mkdirSync(resources, { recursive: true });
  copyFileSync(sourceBinary, bundledBinary);
  chmodSync(bundledBinary, 0o755);
  const ffmpegWorker = app.nestedBinaries.includes("tungstn-video-worker")
    && usesMacosFfmpeg(join(targetDir, "tungstn-video-worker"));
  if (ffmpegWorker) {
    const runtime = join(contents, "Frameworks", "native-video-ffmpeg");
    stageMacosFfmpeg(runtime, join(resources, "native-video-ffmpeg"));
    for (const name of readdirSync(join(runtime, "lib"))) {
      const library = join(runtime, "lib", name);
      if (!name.endsWith(".dylib") || lstatSync(library).isSymbolicLink()) continue;
      const signed = spawnSync("codesign", [
        "--force", ...runtimeFlags, "--sign", signingIdentity, library,
      ], { stdio: "inherit" });
      if (signed.error) throw signed.error;
      if (signed.status !== 0) process.exit(signed.status ?? 1);
    }
  }
  // Sign nested executables before sealing the containing app. The room sidecar resolves
  // its isolated video worker as a sibling in Contents/MacOS, in dev and installed builds.
  for (const binaryName of app.nestedBinaries) {
    const nestedBinary = join(macos, binaryName);
    copyFileSync(join(targetDir, binaryName), nestedBinary);
    chmodSync(nestedBinary, 0o755);
    const nestedEntitlements = [];
    if (app.audioCapture) {
      nestedEntitlements.push(inheritEntitlementsPath);
    }
    // Ad-hoc signatures have no Team ID, so hardened library validation cannot
    // match the development worker to its private dylibs. Keep this exception
    // on that worker only; distribution signing still requires matching teams.
    if (
      !release &&
      signingIdentity === "-" &&
      ffmpegWorker &&
      binaryName === "tungstn-video-worker"
    ) {
      nestedEntitlements.push(devVideoWorkerEntitlementsPath);
    }
    codesignTarget(nestedBinary, nestedEntitlements);
  }
  if (existsSync(iconPath)) {
    copyFileSync(iconPath, join(resources, "icon.icns"));
  }

  writeFileSync(
    join(contents, "Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key>
  <string>${escapeXml(app.binaryName)}</string>
  <key>CFBundleIdentifier</key>
  <string>${escapeXml(app.bundleId)}</string>
  <key>CFBundleName</key>
  <string>${escapeXml(app.displayName)}</string>
  <key>CFBundleDisplayName</key>
  <string>${escapeXml(app.displayName)}</string>
  <key>CFBundleIconFile</key>
  <string>icon</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${escapeXml(bundleVersion)}</string>
  <key>CFBundleVersion</key>
  <string>${escapeXml(bundleVersion)}</string>
  <key>LSBackgroundOnly</key>
  <true/>
${app.audioCapture ? `  <key>NSAudioCaptureUsageDescription</key>
  <string>${escapeXml(audioCaptureUsageDescription)}</string>
  <key>NSMicrophoneUsageDescription</key>
  <string>${escapeXml(microphoneUsageDescription)}</string>
` : ""}${app.inputMonitoring ? `  <key>NSInputMonitoringUsageDescription</key>
  <string>${escapeXml(inputMonitoringUsageDescription)}</string>
` : ""}</dict>
</plist>
`,
  );

  if (release && signingIdentity === "-" && app.inputMonitoring) {
    console.info(
      "info: signing release macOS system helper with an ad-hoc identity; set TUNGSTN_MAC_CODESIGN_IDENTITY or CSC_NAME to use a local self-signed certificate",
    );
  }

  const bundleEntitlements = app.audioCapture ? [inheritEntitlementsPath] : [];
  codesignTarget(stagingBundleRoot, bundleEntitlements);

  const verify = spawnSync(
    "codesign",
    ["--verify", "--strict", "--verbose=2", stagingBundleRoot],
    { stdio: "inherit" },
  );

  if (verify.error) {
    throw verify.error;
  }

  if (verify.status !== 0) {
    process.exit(verify.status ?? 1);
  }

  if (existsSync(bundleRoot)) {
    renameSync(bundleRoot, previousBundleRoot);
  }
  renameSync(stagingBundleRoot, bundleRoot);
  rmSync(previousBundleRoot, { recursive: true, force: true });
}
