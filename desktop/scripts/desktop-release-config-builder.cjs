"use strict";

const defaultPkg = require("../package.json");
const { packagedFiles } = require("./packaged-files.cjs");
const {
  targets,
  readMacSigningMode,
  readWindowsSigningMode,
  fullWindowsPublisher,
  stableVersion,
  distributionRepo,
  readPublicKey,
} = require("../shared/desktop-release.cjs");

function buildDesktopReleaseConfig({
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  pkg = defaultPkg,
  files = packagedFiles(),
  beforePack = require("./stamp-windows-helper.cjs"),
} = {}) {
  const repository = distributionRepo(env.TUNGSTN_RELEASE_REPOSITORY);
  const [owner, repo] = repository.split("/");
  const macSigningMode = readMacSigningMode(env.TUNGSTN_MAC_SIGNING_MODE);
  const windowsSigningMode = readWindowsSigningMode(env.TUNGSTN_WINDOWS_SIGNING_MODE);
  const releasePublicKey = env.TUNGSTN_RELEASE_PUBLIC_KEY || env.TUNGSTN_LINUX_PUBLIC_KEY;
  readPublicKey(releasePublicKey);
  if (!stableVersion(pkg.version) || env.GITHUB_REF_NAME !== "v" + pkg.version
    || targets[platform]?.arch !== arch) {
    throw new Error("Desktop release tag or architecture mismatch");
  }

  let signingMode = "ed25519";
  let forceCodeSigning = false;
  if (platform === "darwin") {
    signingMode = macSigningMode;
    forceCodeSigning = macSigningMode === "developer-id";
  } else if (platform === "win32") {
    signingMode = windowsSigningMode;
    forceCodeSigning = windowsSigningMode === "authenticode";
  }

  const publisher = windowsSigningMode === "authenticode" ? env.TUNGSTN_WINDOWS_PUBLISHER : undefined;
  if (platform === "win32" && windowsSigningMode === "authenticode" && !fullWindowsPublisher(publisher)) {
    throw new Error("Full Windows Authenticode subject DN required");
  }

  const quitInstall = (env.TUNGSTN_QUALIFIED_QUIT_PLATFORMS || "").split(",").includes(platform);
  const tungstnUpdate = {
    repository,
    platform,
    arch,
    releasePublicKey,
    linuxPublicKey: releasePublicKey,
    signingMode,
    quitInstall,
  };
  if (platform === "win32" && windowsSigningMode === "authenticode") {
    tungstnUpdate.publisher = publisher;
  }

  const mac = macSigningMode === "developer-id"
    ? { ...pkg.build.mac, notarize: true, hardenedRuntime: true }
    : { ...pkg.build.mac, notarize: false, hardenedRuntime: false };
  // Only the ZIP is delivered to macOS auto-updaters. This also lets us staple the final DMG independently.
  const dmg = { sign: macSigningMode === "developer-id", writeUpdateInfo: false };

  const win = { ...pkg.build.win };
  if (windowsSigningMode === "authenticode") {
    win.signtoolOptions = { publisherName: publisher };
  } else {
    delete win.signtoolOptions;
  }
  const nsis = windowsSigningMode === "ed25519"
    ? { ...pkg.build.nsis, perMachine: false, allowElevation: false }
    : { ...pkg.build.nsis };

  return {
    ...pkg.build,
    files,
    beforePack,
    publish: { provider: "github", owner, repo },
    extraMetadata: { tungstnUpdate },
    forceCodeSigning,
    mac,
    dmg,
    win,
    nsis,
  };
}

module.exports = { buildDesktopReleaseConfig };
