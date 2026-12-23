import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import release from "../shared/desktop-release.cjs";
import {
  compareAssets,
  resolveReleasePrivateKey,
  resolveReleaseSigningPublicKey,
  signReleaseManifests,
  validatePackages,
  verifyBuildReceipts,
  verifyChecksums,
  writeChecksums,
} from "./desktop-release.mjs";

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const otherKeys = generateKeyPairSync("ed25519");
const key = publicKey.export({ format: "der", type: "spki" }).toString("base64");
const privateKeyDer = privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
const otherPublicKey = otherKeys.publicKey.export({ format: "der", type: "spki" }).toString("base64");
const bytes = Buffer.from("installer fixture");
const digest = createHash("sha512").update(bytes).digest("base64");
function manifest(platform, version = "1.0.1") {
  const url = "Tungstn-" + version + "-" + release.targets[platform].suffix;
  return { version, path: url, sha512: digest, files: [{ url, size: bytes.length, sha512: digest }] };
}
const dirs = [];
function stageReleaseFixture(dir, version = "1.0.1") {
  for (const [platform, target] of Object.entries(release.targets)) {
    const value = manifest(platform, version);
    const raw = Buffer.from(JSON.stringify(value));
    writeFileSync(path.join(dir, target.manifest), raw);
    writeFileSync(path.join(dir, value.path), bytes);
    if (platform !== "linux") writeFileSync(path.join(dir, value.path + ".blockmap"), "map");
    if (platform === "darwin") writeFileSync(path.join(dir, value.path.replace(".zip", ".dmg")), "dmg");
  }
  signReleaseManifests(dir, privateKey);
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
describe("desktop release verification", () => {
  it("validates explicit signing modes with fail-closed defaults", () => {
    expect(release.readMacSigningMode(undefined)).toBe("developer-id");
    expect(release.readMacSigningMode("")).toBe("developer-id");
    expect(release.readMacSigningMode("developer-id")).toBe("developer-id");
    expect(release.readMacSigningMode("adhoc")).toBe("adhoc");
    expect(() => release.readMacSigningMode("unsigned")).toThrow("macOS signing mode");

    expect(release.readWindowsSigningMode(undefined)).toBe("authenticode");
    expect(release.readWindowsSigningMode("")).toBe("authenticode");
    expect(release.readWindowsSigningMode("authenticode")).toBe("authenticode");
    expect(release.readWindowsSigningMode("ed25519")).toBe("ed25519");
    expect(() => release.readWindowsSigningMode("adhoc")).toThrow("Windows signing mode");

    expect(release.readSigningMode("linux", undefined)).toBe("ed25519");
    expect(release.readSigningMode("linux", "ed25519")).toBe("ed25519");
    expect(() => release.readSigningMode("linux", "adhoc")).toThrow("Linux signing mode");
    expect(release.readSigningMode("darwin", "adhoc")).toBe("adhoc");
    expect(release.readSigningMode("win32", "ed25519")).toBe("ed25519");
  });

  it("resolves release Ed25519 keys from TUNGSTN_RELEASE_* with fallback to TUNGSTN_LINUX_*", () => {
    expect(resolveReleasePrivateKey({ TUNGSTN_RELEASE_PRIVATE_KEY: privateKeyDer }).asymmetricKeyType).toBe("ed25519");
    expect(resolveReleasePrivateKey({ TUNGSTN_LINUX_PRIVATE_KEY: privateKeyDer }).asymmetricKeyType).toBe("ed25519");
    expect(() => resolveReleasePrivateKey({})).toThrow("private key");

    expect(resolveReleaseSigningPublicKey({ TUNGSTN_RELEASE_PUBLIC_KEY: key })).toBe(key);
    expect(resolveReleaseSigningPublicKey({ TUNGSTN_LINUX_PUBLIC_KEY: key })).toBe(key);
    expect(resolveReleaseSigningPublicKey({
      TUNGSTN_RELEASE_SIGNING_PUBLIC_KEY: otherPublicKey,
      TUNGSTN_RELEASE_PUBLIC_KEY: key,
    })).toBe(otherPublicKey);
    expect(resolveReleaseSigningPublicKey({
      TUNGSTN_LINUX_SIGNING_PUBLIC_KEY: otherPublicKey,
      TUNGSTN_RELEASE_PUBLIC_KEY: key,
    })).toBe(otherPublicKey);
    expect(() => resolveReleaseSigningPublicKey({})).toThrow("public key");
  });

  it("requires signing-job digests and IDs from the same commit and workflow run", () => {
    const sha = "a".repeat(40);
    const receipts = {};
    const artifacts = Object.entries(release.targets).map(([platform, { arch }], i) => {
      const id = i + 1;
      const digest = String(id).repeat(64);
      receipts["receipt_" + platform] = id + ":" + digest;
      return { id, digest: "sha256:" + digest, name: "desktop-release-" + platform + "-" + arch,
        expired: false, workflow_run: { id: 12, head_sha: sha } };
    });
    const verify = (items) => verifyBuildReceipts(receipts, items, "12", sha);
    expect(verify(artifacts)).toHaveLength(3);
    for (const change of [
      { id: 99 }, { digest: "sha256:" + "0".repeat(64) }, { expired: true },
      { name: "desktop-test-linux-x64" }, { workflow_run: { id: 13, head_sha: sha } },
      { workflow_run: { id: 12, head_sha: "b".repeat(40) } },
    ]) {
      expect(() => verify([{ ...artifacts[0], ...change }, ...artifacts.slice(1)])).toThrow();
    }
  });

  it("requires an authentic Ed25519 manifest signature on every platform", () => {
    for (const platform of Object.keys(release.targets)) {
      const value = manifest(platform);
      const raw = Buffer.from(JSON.stringify(value));
      const sig = sign(null, raw, privateKey);
      expect(release.readManifest(raw, "v1.0.1", platform, sig, key).files[0].url).toBe(value.path);
      expect(() => release.readManifest(raw, "v1.0.1", platform, undefined, key)).toThrow("signature");
      expect(() => release.readManifest(raw, "v1.0.1", platform, sig.subarray(0, 63), key)).toThrow("signature");
      expect(() => release.readManifest(raw, "v1.0.1", platform, sig, otherPublicKey)).toThrow("signature");
      const tamperedSig = Buffer.from(sig);
      tamperedSig[0] ^= 1;
      expect(() => release.readManifest(raw, "v1.0.1", platform, tamperedSig, key)).toThrow("signature");
      expect(() => release.readManifest(Buffer.from("!invalid YAML"), "v1.0.1", platform, sig, key)).toThrow("signature");
      expect(() => release.readManifest(raw, "v1.0.2", platform, sig, key)).toThrow();
      for (const url of ["Tungstn-1.0.1-linux-arm64.AppImage", "../elsewhere", "https://example.com/file"]) {
        const altered = Buffer.from(JSON.stringify({ ...value, files: [{ ...value.files[0], url }] }));
        expect(() => release.readManifest(altered, "v1.0.1", platform, sign(null, altered, privateKey), key)).toThrow();
      }
    }
  });

  it("requires all three signed manifests, blockmaps and exact package bytes", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "desktop-release-test-"));
    dirs.push(dir);
    stageReleaseFixture(dir);
    const expected = await validatePackages(dir, "v1.0.1", key);
    expect(expected).toBeInstanceOf(Set);
    expect(expected.has("latest-linux.yml.sig")).toBe(true);
    expect(expected.has("latest.yml.sig")).toBe(true);
    expect(expected.has("latest-mac.yml.sig")).toBe(true);

    // Tampered Windows or macOS signature must be rejected.
    for (const sigFile of ["latest.yml.sig", "latest-mac.yml.sig"]) {
      const sigPath = path.join(dir, sigFile);
      const original = readFileSync(sigPath);
      const bad = Buffer.from(original);
      bad[0] ^= 0xff;
      writeFileSync(sigPath, bad);
      await expect(validatePackages(dir, "v1.0.1", key)).rejects.toThrow("signature");
      writeFileSync(sigPath, original);
    }

    const win = path.join(dir, manifest("win32").path);
    writeFileSync(win, Buffer.alloc(bytes.length));
    await expect(validatePackages(dir, "v1.0.1", key)).rejects.toThrow();
    rmSync(win);
    await expect(validatePackages(dir, "v1.0.1", key)).rejects.toThrow();
  });

  it("generates and validates signed SHA256SUMS across every release artifact", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "desktop-release-checksums-"));
    dirs.push(dir);
    stageReleaseFixture(dir);
    const expected = await validatePackages(dir, "v1.0.1", key);
    writeFileSync(path.join(dir, "provenance.json"), '{"ok":true}\n');
    expected.add("provenance.json");
    await writeChecksums(dir, expected, privateKey);
    await expect(verifyChecksums(dir, expected, key)).resolves.toBeUndefined();

    // Wrong key fails.
    await expect(verifyChecksums(dir, expected, otherPublicKey)).rejects.toThrow("signature");

    // Tampered SHA256SUMS fails signature verification.
    const sumsPath = path.join(dir, "SHA256SUMS");
    const originalSums = readFileSync(sumsPath);
    writeFileSync(sumsPath, Buffer.concat([originalSums, Buffer.from("0".repeat(64) + "  extra.bin\n")]));
    await expect(verifyChecksums(dir, expected, key)).rejects.toThrow("signature");
    writeFileSync(sumsPath, originalSums);

    // Tampered artifact fails checksum verification.
    const provPath = path.join(dir, "provenance.json");
    writeFileSync(provPath, '{"ok":false}\n');
    await expect(verifyChecksums(dir, expected, key)).rejects.toThrow("Checksum mismatch");
    writeFileSync(provPath, '{"ok":true}\n');

    // Missing expected artifact entry fails set check.
    const extraExpected = new Set([...expected, "missing.tar.gz"]);
    await expect(verifyChecksums(dir, extraExpected, key)).rejects.toThrow("do not match");
  });

  it("allows a draft retry only when every existing byte matches", () => {
    const local = new Map([["installer", "abc"]]);
    const found = { name: "installer", state: "uploaded", digest: "sha256:abc" };
    expect(() => compareAssets([found], local)).not.toThrow();
    expect(() => compareAssets([{ ...found, digest: "sha256:def" }], local)).toThrow();
    expect(() => compareAssets([{ ...found, name: "extra" }], local)).toThrow();
  });
});
