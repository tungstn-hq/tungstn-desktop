import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import pkg from "../package.json" with { type: "json" };
import { buildDesktopReleaseConfig } from "./desktop-release-config-builder.cjs";

const { publicKey } = generateKeyPairSync("ed25519");
const releaseKey = publicKey.export({ format: "der", type: "spki" }).toString("base64");
const baseEnv = {
  TUNGSTN_RELEASE_REPOSITORY: "tungstn-hq/tungstn-desktop",
  TUNGSTN_RELEASE_PUBLIC_KEY: releaseKey,
  GITHUB_REF_NAME: "v" + pkg.version,
};
const publisher = "CN=Tungstn Example, O=Tungstn, C=US";

describe("buildDesktopReleaseConfig", () => {
  it("defaults macOS to developer-id and Windows to authenticode (fail-closed)", () => {
    expect(() => buildDesktopReleaseConfig({
      env: baseEnv,
      platform: "win32",
      arch: "x64",
      files: ["dist/**"],
    })).toThrow("Authenticode");

    const winAuth = buildDesktopReleaseConfig({
      env: { ...baseEnv, TUNGSTN_WINDOWS_PUBLISHER: publisher },
      platform: "win32",
      arch: "x64",
      files: ["dist/**"],
    });
    expect(winAuth.forceCodeSigning).toBe(true);
    expect(winAuth.win.signtoolOptions).toEqual({ publisherName: publisher });
    expect(winAuth.nsis.perMachine).toBeUndefined();
    expect(winAuth.nsis.allowElevation).toBeUndefined();
    expect(winAuth.extraMetadata.tungstnUpdate).toMatchObject({
      platform: "win32",
      signingMode: "authenticode",
      publisher,
      releasePublicKey: releaseKey,
    });

    const macDev = buildDesktopReleaseConfig({
      env: baseEnv,
      platform: "darwin",
      arch: "arm64",
      files: ["dist/**"],
    });
    expect(macDev.forceCodeSigning).toBe(true);
    expect(macDev.mac.notarize).toBe(true);
    expect(macDev.mac.hardenedRuntime).toBe(true);
    expect(macDev.dmg).toEqual({ sign: true, writeUpdateInfo: false });
    expect(macDev.extraMetadata.tungstnUpdate).toMatchObject({
      platform: "darwin",
      signingMode: "developer-id",
      releasePublicKey: releaseKey,
    });
    expect(macDev.extraMetadata.tungstnUpdate.publisher).toBeUndefined();
  });

  it("configures Windows ed25519 mode as per-user-only without publisher or forced signing", () => {
    const winEd25519 = buildDesktopReleaseConfig({
      env: {
        ...baseEnv,
        TUNGSTN_WINDOWS_SIGNING_MODE: "ed25519",
        TUNGSTN_WINDOWS_PUBLISHER: publisher,
      },
      platform: "win32",
      arch: "x64",
      files: ["dist/**"],
    });
    expect(winEd25519.forceCodeSigning).toBe(false);
    expect(winEd25519.win.signtoolOptions).toBeUndefined();
    expect(winEd25519.nsis).toMatchObject({
      oneClick: false,
      allowToChangeInstallationDirectory: true,
      perMachine: false,
      allowElevation: false,
    });
    expect(winEd25519.beforePack).toBeTypeOf("function");
    expect(winEd25519.publish).toEqual({ provider: "github", owner: "tungstn-hq", repo: "tungstn-desktop" });
    expect(winEd25519.extraMetadata.tungstnUpdate).toEqual({
      repository: "tungstn-hq/tungstn-desktop",
      platform: "win32",
      arch: "x64",
      releasePublicKey: releaseKey,
      signingMode: "ed25519",
      quitInstall: false,
    });
  });

  it("configures macOS adhoc mode without notarization or hardened runtime", () => {
    const macAdhoc = buildDesktopReleaseConfig({
      env: {
        ...baseEnv,
        TUNGSTN_MAC_SIGNING_MODE: "adhoc",
      },
      platform: "darwin",
      arch: "arm64",
      files: ["dist/**"],
    });
    expect(macAdhoc.forceCodeSigning).toBe(false);
    expect(macAdhoc.mac.notarize).toBe(false);
    expect(macAdhoc.mac.hardenedRuntime).toBe(false);
    expect(macAdhoc.dmg).toEqual({ sign: false, writeUpdateInfo: false });
    expect(macAdhoc.publish).toEqual({ provider: "github", owner: "tungstn-hq", repo: "tungstn-desktop" });
    expect(macAdhoc.extraMetadata.tungstnUpdate).toEqual({
      repository: "tungstn-hq/tungstn-desktop",
      platform: "darwin",
      arch: "arm64",
      releasePublicKey: releaseKey,
      signingMode: "adhoc",
      quitInstall: false,
    });
  });

  it("configures Linux Ed25519 releases and rejects missing keys or unknown signing modes", () => {
    const linux = buildDesktopReleaseConfig({
      env: {
        TUNGSTN_RELEASE_REPOSITORY: "tungstn-hq/tungstn-desktop",
        TUNGSTN_RELEASE_PUBLIC_KEY: releaseKey,
        GITHUB_REF_NAME: "v" + pkg.version,
      },
      platform: "linux",
      arch: "x64",
      files: ["dist/**"],
    });
    expect(linux.extraMetadata.tungstnUpdate).toMatchObject({
      signingMode: "ed25519",
      releasePublicKey: releaseKey,
    });
    expect(() => buildDesktopReleaseConfig({
      env: {
        TUNGSTN_RELEASE_REPOSITORY: "tungstn-hq/tungstn-desktop",
        GITHUB_REF_NAME: "v" + pkg.version,
      },
      platform: "linux",
      arch: "x64",
      files: ["dist/**"],
    })).toThrow();
    expect(() => buildDesktopReleaseConfig({
      env: { ...baseEnv, TUNGSTN_MAC_SIGNING_MODE: "invalid" },
      platform: "darwin",
      arch: "arm64",
      files: ["dist/**"],
    })).toThrow("macOS signing mode");
    expect(() => buildDesktopReleaseConfig({
      env: { ...baseEnv, TUNGSTN_WINDOWS_SIGNING_MODE: "invalid" },
      platform: "win32",
      arch: "x64",
      files: ["dist/**"],
    })).toThrow("Windows signing mode");
  });
});
