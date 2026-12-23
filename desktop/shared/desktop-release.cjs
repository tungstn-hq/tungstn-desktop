"use strict";
const { createPublicKey, verify } = require("node:crypto");

const targets = {
  linux: { manifest: "latest-linux.yml", suffix: "linux-x86_64.AppImage", arch: "x64" },
  win32: { manifest: "latest.yml", suffix: "win-x64.exe", arch: "x64" },
  darwin: { manifest: "latest-mac.yml", suffix: "mac-arm64.zip", arch: "arm64" },
};

const MAC_SIGNING_MODES = new Set(["developer-id", "adhoc"]);
const WINDOWS_SIGNING_MODES = new Set(["authenticode", "ed25519"]);

function readMacSigningMode(value) {
  if (value == null || value === "") return "developer-id";
  if (typeof value === "string" && MAC_SIGNING_MODES.has(value)) return value;
  throw new Error("Invalid macOS signing mode");
}

function readWindowsSigningMode(value) {
  if (value == null || value === "") return "authenticode";
  if (typeof value === "string" && WINDOWS_SIGNING_MODES.has(value)) return value;
  throw new Error("Invalid Windows signing mode");
}

function readSigningMode(platform, value) {
  if (platform === "darwin") return readMacSigningMode(value);
  if (platform === "win32") return readWindowsSigningMode(value);
  if (platform === "linux") {
    if (value == null || value === "" || value === "ed25519") return "ed25519";
    throw new Error("Invalid Linux signing mode");
  }
  throw new Error("Invalid release target");
}

function fullWindowsPublisher(value) {
  return typeof value === "string" && /(?:^|, )CN=[^,]+/.test(value) && /, [A-Za-z][A-Za-z0-9.]*=/.test(value)
    && !/[\x00-\x1f]/.test(value);
}

function stableVersion(value) {
  return typeof value === "string" && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value)
    && value.split(".").every(part => Number.isSafeInteger(Number(part)));
}

function compareVersions(left, right) {
  if (!stableVersion(left) || !stableVersion(right)) throw new Error("Expected stable versions");
  const a = left.split(".").map(Number), b = right.split(".").map(Number);
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

function distributionRepo(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/.test(value)
    || value.split("/").some(part => part === "." || part === "..")) throw new Error("Invalid desktop release repository");
  return value;
}

function readPublicKey(encoded) {
  if (typeof encoded !== "string" || !encoded) throw new Error("Expected an Ed25519 release key");
  const key = createPublicKey({ key: Buffer.from(encoded, "base64"), format: "der", type: "spki" });
  if (key.asymmetricKeyType !== "ed25519") throw new Error("Expected an Ed25519 release key");
  return key;
}

function verifyReleaseSignature(bytes, signature, publicKey) {
  if (!Buffer.isBuffer(signature) || signature.length !== 64 || !verify(null, bytes, readPublicKey(publicKey), signature)) {
    throw new Error("Invalid release signature");
  }
}

function readManifest(bytes, tag, platform, signature, publicKey) {
  const { load, JSON_SCHEMA } = require("js-yaml");
  const target = targets[platform];
  if (!target || !tag.startsWith("v") || !stableVersion(tag.slice(1))) throw new Error("Invalid release target");
  verifyReleaseSignature(bytes, signature, publicKey);
  const version = tag.slice(1);
  const info = load(bytes.toString("utf8"), { schema: JSON_SCHEMA });
  const expected = "Tungstn-" + version + "-" + target.suffix;
  if (!info || info.version !== version || !Array.isArray(info.files) || info.files.length !== 1
    || info.packages || info.path !== expected || info.files[0]?.url !== expected) {
    throw new Error("Unexpected update manifest or asset");
  }
  const { url, size, sha512, blockMapSize, isAdminRightsRequired } = info.files[0];
  if (!Number.isSafeInteger(size) || size <= 0 || typeof sha512 !== "string" || info.sha512 !== sha512
    || !/^[a-zA-Z0-9+/]{86}==$/.test(sha512) || Buffer.from(sha512, "base64").toString("base64") !== sha512
    || (blockMapSize != null && (!Number.isSafeInteger(blockMapSize) || blockMapSize <= 0 || blockMapSize >= size))) {
    throw new Error("Invalid update digest or size");
  }
  // Supply only the validated file. No legacy package URL, secondary digest or installer arguments cross this boundary.
  return { version, path: url, sha512, releaseDate: info.releaseDate, files: [{
    url, size, sha512, ...(blockMapSize ? { blockMapSize } : {}), isAdminRightsRequired: isAdminRightsRequired === true,
  }] };
}

module.exports = {
  targets,
  readMacSigningMode,
  readWindowsSigningMode,
  readSigningMode,
  fullWindowsPublisher,
  stableVersion,
  compareVersions,
  distributionRepo,
  readPublicKey,
  verifyReleaseSignature,
  readManifest,
};
