import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const checkUsernameFonts = require("./check-username-fonts-package.cjs");
const { selectPackagedFontEntries } = checkUsernameFonts;

const builderRequire = createRequire(require.resolve("electron-builder"));
const asar = createRequire(builderRequire.resolve("app-builder-lib"))("@electron/asar");

const tempDirs = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("check-username-fonts-package", () => {
  it("matches packaged font entries with both POSIX and Windows asar path separators while preserving native extract paths", () => {
    expect(
      selectPackagedFontEntries([
        "/dist",
        "/dist/assets",
        "/dist/assets/bungee-abc123.ttf",
        "\\dist\\assets\\press-start-2p-def456.ttf",
        "dist/assets/syne-789.ttf",
        "\\dist\\assets\\icon.svg",
        "/node_modules/some-pkg/dist/assets/unrelated.ttf",
      ]),
    ).toEqual([
      "dist/assets/bungee-abc123.ttf",
      "dist\\assets\\press-start-2p-def456.ttf",
      "dist/assets/syne-789.ttf",
    ]);
  });

  it("verifies packaged username fonts inside a real app.asar archive", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "tungstn-username-fonts-"));
    tempDirs.push(dir);

    const vendorRoot = path.resolve(import.meta.dirname, "../vendor/username-fonts");
    const manifest = JSON.parse(readFileSync(path.join(vendorRoot, "manifest.json"), "utf8"));

    const appSourceDir = path.join(dir, "app-src");
    const distAssetsDir = path.join(appSourceDir, "dist", "assets");
    mkdirSync(distAssetsDir, { recursive: true });
    for (const font of manifest) {
      const sourceFont = path.join(vendorRoot, font.id, font.original_filename);
      cpSync(sourceFont, path.join(distAssetsDir, `${font.id}-hashed.ttf`));
    }

    const appOutDir = path.join(dir, "win-unpacked");
    const resourcesDir = path.join(appOutDir, "resources");
    mkdirSync(resourcesDir, { recursive: true });
    await asar.createPackage(appSourceDir, path.join(resourcesDir, "app.asar"));

    const licensesDir = path.join(resourcesDir, "licenses", "username-fonts");
    mkdirSync(licensesDir, { recursive: true });
    cpSync(path.join(vendorRoot, "manifest.json"), path.join(licensesDir, "manifest.json"));
    for (const font of manifest) {
      const fontLicenseDir = path.join(licensesDir, font.id);
      mkdirSync(fontLicenseDir, { recursive: true });
      cpSync(path.join(vendorRoot, font.id, "OFL.txt"), path.join(fontLicenseDir, "OFL.txt"));
    }

    await expect(
      checkUsernameFonts({
        appOutDir,
        electronPlatformName: "win32",
        packager: { appInfo: { productFilename: "Tungstn Desktop" } },
      }),
    ).resolves.toBeUndefined();

    // Tampering with one packaged font must fail verification.
    const tamperedDir = path.join(dir, "app-src-tampered");
    cpSync(appSourceDir, tamperedDir, { recursive: true });
    rmSync(path.join(tamperedDir, "dist", "assets", `${manifest[0].id}-hashed.ttf`));
    const tamperedOutDir = path.join(dir, "win-unpacked-tampered");
    cpSync(appOutDir, tamperedOutDir, { recursive: true });
    rmSync(path.join(tamperedOutDir, "resources", "app.asar"));
    await asar.createPackage(tamperedDir, path.join(tamperedOutDir, "resources", "app.asar"));

    await expect(
      checkUsernameFonts({
        appOutDir: tamperedOutDir,
        electronPlatformName: "win32",
        packager: { appInfo: { productFilename: "Tungstn Desktop" } },
      }),
    ).rejects.toThrow(`Packaged font missing or modified: ${manifest[0].id}`);
  });
});
