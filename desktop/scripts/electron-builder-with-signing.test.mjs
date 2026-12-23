import { createRequire } from "node:module";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { prepareElectronBuilderRun } from "./electron-builder-with-signing.mjs";

const scriptDir = path.resolve(import.meta.dirname);
const builderRequire = createRequire(createRequire(import.meta.url).resolve("electron-builder"));
const appBuilderLibRequire = createRequire(builderRequire.resolve("app-builder-lib/package.json"));

describe("prepareElectronBuilderRun", () => {
  it("enables CSC_FOR_PULL_REQUEST and strips signing secrets only for non-distribution macOS ad-hoc builds", () => {
    const { args, env } = prepareElectronBuilderRun({
      rawArgs: ["--", "--publish", "never"],
      scriptDir,
      platform: "darwin",
      env: {
        GITHUB_EVENT_NAME: "pull_request",
        TUNGSTN_DISTRIBUTION_BUILD: "0",
        CSC_LINK: "secret-p12",
        CSC_KEY_PASSWORD: "secret-password",
        CSC_NAME: "Some Cert",
        APPLE_ID: "dev@example.com",
        APPLE_APP_SPECIFIC_PASSWORD: "app-password",
      },
      resolveIdentity: () => "-",
    });

    expect(args).toEqual([
      "--publish",
      "never",
      "--config",
      path.join(scriptDir, "desktop-local-config.cjs"),
      "-c.mac.identity=-",
    ]);
    expect(env.CSC_FOR_PULL_REQUEST).toBe("true");
    expect(env.CSC_LINK).toBeUndefined();
    expect(env.CSC_KEY_PASSWORD).toBeUndefined();
    expect(env.CSC_NAME).toBeUndefined();
    expect(env.APPLE_ID).toBeUndefined();
    expect(env.APPLE_APP_SPECIFIC_PASSWORD).toBeUndefined();
  });

  it("does not enable CSC_FOR_PULL_REQUEST for macOS distribution builds or certificate identities", () => {
    const distRun = prepareElectronBuilderRun({
      rawArgs: ["--publish", "never"],
      scriptDir,
      platform: "darwin",
      env: {
        TUNGSTN_DISTRIBUTION_BUILD: "1",
        APPLE_ID: "release@example.com",
      },
      resolveIdentity: () => "Developer ID Application: Example Corp (TEAM123456)",
    });

    expect(distRun.args).toEqual([
      "--publish",
      "never",
      "--config",
      path.join(scriptDir, "desktop-release-config.cjs"),
      "-c.mac.identity=Example Corp (TEAM123456)",
    ]);
    expect(distRun.env.CSC_FOR_PULL_REQUEST).toBeUndefined();
    expect(distRun.env.APPLE_ID).toBe("release@example.com");

    const localCertRun = prepareElectronBuilderRun({
      rawArgs: ["--publish", "never"],
      scriptDir,
      platform: "darwin",
      env: {
        TUNGSTN_DISTRIBUTION_BUILD: "0",
      },
      resolveIdentity: () => "tungstn-codesign-certificate",
    });

    expect(localCertRun.args).toContain("-c.mac.identity=tungstn-codesign-certificate");
    expect(localCertRun.env.CSC_FOR_PULL_REQUEST).toBeUndefined();
  });

  it("strips signing secrets without enabling CSC_FOR_PULL_REQUEST for macOS ad-hoc distribution builds", () => {
    const adhocDistRun = prepareElectronBuilderRun({
      rawArgs: ["--publish", "never"],
      scriptDir,
      platform: "darwin",
      env: {
        TUNGSTN_DISTRIBUTION_BUILD: "1",
        TUNGSTN_MAC_SIGNING_MODE: "adhoc",
        TUNGSTN_MAC_CODESIGN_IDENTITY: "-",
        CSC_LINK: "stale-cert",
        APPLE_ID: "stale@example.com",
      },
      resolveIdentity: () => "-",
    });

    expect(adhocDistRun.args).toEqual([
      "--publish",
      "never",
      "--config",
      path.join(scriptDir, "desktop-release-config.cjs"),
      "-c.mac.identity=-",
    ]);
    expect(adhocDistRun.env.CSC_FOR_PULL_REQUEST).toBeUndefined();
    expect(adhocDistRun.env.CSC_LINK).toBeUndefined();
    expect(adhocDistRun.env.APPLE_ID).toBeUndefined();
  });

  it("leaves non-macOS builds without mac identity or PR signing flags", () => {
    const { args, env } = prepareElectronBuilderRun({
      rawArgs: ["--publish", "never"],
      scriptDir,
      platform: "win32",
      env: {
        TUNGSTN_DISTRIBUTION_BUILD: "0",
      },
      resolveIdentity: () => {
        throw new Error("should not resolve macOS identity on win32");
      },
    });

    expect(args).toEqual([
      "--publish",
      "never",
      "--config",
      path.join(scriptDir, "desktop-local-config.cjs"),
    ]);
    expect(env.CSC_FOR_PULL_REQUEST).toBeUndefined();
  });

  it("strips Windows certificate env vars in win32 ed25519 distribution builds while preserving them in authenticode mode", () => {
    const ed25519Run = prepareElectronBuilderRun({
      rawArgs: ["--publish", "never"],
      scriptDir,
      platform: "win32",
      env: {
        TUNGSTN_DISTRIBUTION_BUILD: "1",
        TUNGSTN_WINDOWS_SIGNING_MODE: "ed25519",
        WIN_CSC_LINK: "stale-win-cert",
        WIN_CSC_KEY_PASSWORD: "stale-password",
        CSC_LINK: "stale-csc",
      },
      resolveIdentity: () => {
        throw new Error("should not resolve macOS identity on win32");
      },
    });

    expect(ed25519Run.env.WIN_CSC_LINK).toBeUndefined();
    expect(ed25519Run.env.WIN_CSC_KEY_PASSWORD).toBeUndefined();
    expect(ed25519Run.env.CSC_LINK).toBeUndefined();

    const authRun = prepareElectronBuilderRun({
      rawArgs: ["--publish", "never"],
      scriptDir,
      platform: "win32",
      env: {
        TUNGSTN_DISTRIBUTION_BUILD: "1",
        TUNGSTN_WINDOWS_SIGNING_MODE: "authenticode",
        WIN_CSC_LINK: "real-win-cert",
        WIN_CSC_KEY_PASSWORD: "real-password",
      },
      resolveIdentity: () => {
        throw new Error("should not resolve macOS identity on win32");
      },
    });

    expect(authRun.env.WIN_CSC_LINK).toBe("real-win-cert");
    expect(authRun.env.WIN_CSC_KEY_PASSWORD).toBe("real-password");
  });

  it("resolves explicit ad-hoc '-' identity in app-builder-lib without matching hyphenated keychain certificates", async () => {
    const { MacTargetHelper } = appBuilderLibRequire("./out/mac/MacTargetHelper");
    const macCodeSign = appBuilderLibRequire("./out/codeSign/macCodeSign");
    const previousIdentities = macCodeSign.findIdentityRawResult;
    macCodeSign.findIdentityRawResult = Promise.resolve([
      'E7BF29AC82BB557A8DC599BDDAA0BDBAA1078B47 "tungstn-codesign-certificate"',
    ]);
    try {
      const helper = new MacTargetHelper({ forceCodeSigning: false });
      const identity = await helper.findSigningIdentity(false, false, "-", null, {
        hardenedRuntime: false,
      });
      expect(identity?.name).toBe("-");
      expect(identity?.hash).toBeUndefined();

      const trimmedIdentity = await helper.findSigningIdentity(false, false, " - ", null, {
        hardenedRuntime: false,
      });
      expect(trimmedIdentity?.name).toBe("-");
      expect(trimmedIdentity?.hash).toBeUndefined();
    } finally {
      macCodeSign.findIdentityRawResult = previousIdentities;
    }
  });
});
