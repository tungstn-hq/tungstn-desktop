import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { macCodesignIdentity } from "./macos-codesign-identity.mjs";

describe("macCodesignIdentity", () => {
  it("requires Developer ID Application identity and team by default in distribution builds", () => {
    expect(macCodesignIdentity({
      env: {
        TUNGSTN_DISTRIBUTION_BUILD: "1",
        APPLE_TEAM_ID: "TEAM123456",
        TUNGSTN_MAC_CODESIGN_IDENTITY: "Developer ID Application: Example Corp (TEAM123456)",
      },
    })).toBe("Developer ID Application: Example Corp (TEAM123456)");

    expect(() => macCodesignIdentity({
      env: {
        TUNGSTN_DISTRIBUTION_BUILD: "1",
        TUNGSTN_MAC_CODESIGN_IDENTITY: "-",
      },
    })).toThrow("Developer ID Application");

    expect(() => macCodesignIdentity({
      env: {
        TUNGSTN_DISTRIBUTION_BUILD: "1",
        TUNGSTN_MAC_SIGNING_MODE: "developer-id",
        TUNGSTN_MAC_CODESIGN_IDENTITY: "Developer ID Application: Example Corp (TEAM123456)",
      },
    })).toThrow("Developer ID Application");
  });

  it("requires identity '-' without APPLE_TEAM_ID in adhoc distribution builds", () => {
    expect(macCodesignIdentity({
      env: {
        TUNGSTN_DISTRIBUTION_BUILD: "1",
        TUNGSTN_MAC_SIGNING_MODE: "adhoc",
        TUNGSTN_MAC_CODESIGN_IDENTITY: "-",
      },
    })).toBe("-");

    expect(() => macCodesignIdentity({
      env: {
        TUNGSTN_DISTRIBUTION_BUILD: "1",
        TUNGSTN_MAC_SIGNING_MODE: "adhoc",
      },
    })).toThrow("TUNGSTN_MAC_CODESIGN_IDENTITY=-");

    expect(() => macCodesignIdentity({
      env: {
        TUNGSTN_DISTRIBUTION_BUILD: "1",
        TUNGSTN_MAC_SIGNING_MODE: "adhoc",
        TUNGSTN_MAC_CODESIGN_IDENTITY: "Developer ID Application: Example Corp (TEAM123456)",
      },
    })).toThrow("TUNGSTN_MAC_CODESIGN_IDENTITY=-");

    expect(() => macCodesignIdentity({
      env: {
        TUNGSTN_DISTRIBUTION_BUILD: "1",
        TUNGSTN_MAC_SIGNING_MODE: "unknown",
        TUNGSTN_MAC_CODESIGN_IDENTITY: "-",
      },
    })).toThrow("macOS signing mode");
  });

  it("loads without desktop/node_modules installed so sidecar staging works before pnpm install", () => {
    const temp = mkdtempSync(path.join(os.tmpdir(), "tungstn-codesign-no-deps-"));
    try {
      mkdirSync(path.join(temp, "scripts"));
      mkdirSync(path.join(temp, "shared"));
      cpSync(path.join(import.meta.dirname, "macos-codesign-identity.mjs"), path.join(temp, "scripts/macos-codesign-identity.mjs"));
      cpSync(path.join(import.meta.dirname, "../shared/desktop-release.cjs"), path.join(temp, "shared/desktop-release.cjs"));
      const moduleUrl = pathToFileURL(path.join(temp, "scripts/macos-codesign-identity.mjs")).href;
      const output = execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import { macCodesignIdentity } from ${JSON.stringify(moduleUrl)}; console.log(macCodesignIdentity({ env: { TUNGSTN_DISTRIBUTION_BUILD: "1", TUNGSTN_MAC_SIGNING_MODE: "adhoc", TUNGSTN_MAC_CODESIGN_IDENTITY: "-" } }));`,
        ],
        { cwd: temp, encoding: "utf8" },
      );
      expect(output.trim()).toBe("-");
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });
});
