import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ALLOWED_USERNAME_FONTS,
  isAllowedBundledLicenseId,
  listBundledLicenses,
  readBundledLicense,
  type BundledLicenseLocatorOptions,
} from "./bundled-licenses";

const REPO_ROOT = path.resolve(__dirname, "..", "..");

function devOptions(): BundledLicenseLocatorOptions {
  return {
    isPackaged: false,
    resourcesPath: path.join(REPO_ROOT, "nonexistent-resources"),
    appPath: path.join(REPO_ROOT, "desktop"),
    electronDir: __dirname,
    repoRoot: REPO_ROOT,
  };
}

describe("bundled licenses", () => {
  const tempDirs: string[] = [];

  function createTempDir(prefix: string): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("lists and reads all bundled dev-mode notices from the repository", async () => {
    const options = devOptions();
    const entries = await listBundledLicenses(options);

    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    const expectedIds = [
      "licensing-overview",
      "gpl-3.0",
      "element-web-scroll-panel",
      "apache-2.0",
      "lgpl-3.0",
      "sharp-libvips",
      "livekit-rust",
      "reqwest-patched",
      "libsqlite3-sys-patched",
      "exiv2-readme",
      "exiv2-copying",
      "exiv2-xmpsdk",
      "exiv2-expat",
      "exiv2-zlib",
      "exiv2-brotli",
      "exiv2-inih",
      "ffmpeg-readme",
      "ffmpeg-nv-codec-headers",
      "ffmpeg-vulkan-headers",
      "ffmpeg-vulkan-headers-mit",
      "webrtc-readme",
      "chiptune3",
      "libopenmpt",
      "adguard-tsurlfilter",
      "url-tracking-license",
      "url-tracking-readme",
      "inventory:npm",
      "inventory:cargo",
      ...ALLOWED_USERNAME_FONTS.map((font) => `font:${font.id}`),
    ];

    for (const id of expectedIds) {
      const entry = byId.get(id);
      expect(entry, `expected bundled entry ${id}`).toBeDefined();
      expect(entry?.available, `${id} should be available in dev mode`).toBe(true);
    }

    const deprecatedOrNonSpdx = new Set(["GPL-3.0", "MIT / BSD-3-Clause", "MIT / BSD / Multiple"]);
    for (const entry of entries) {
      expect(deprecatedOrNonSpdx.has(entry.license), `invalid badge on ${entry.id}: ${entry.license}`).toBe(false);
    }

    const fontEntries = entries.filter((entry) => entry.category === "fonts");
    expect(fontEntries).toHaveLength(19);
    expect(byId.get("font:press_start_2p")?.title).toBe("Pixelify Sans");
    expect(byId.get("font:creepster")?.summary).toContain('Reserved Font Names "Creepster"');
    expect(byId.get("font:righteous")?.summary).toContain('Reserved Font Names "Righteous"');
    expect(byId.get("font:rye")?.summary).toContain('Reserved Font Name "Rye"');
    expect(byId.get("font:monoton")?.summary).toContain('Reserved Font Names "Monoton"');
    expect(byId.get("font:limelight")?.summary).toContain('Reserved Font Name "Limelight"');
    expect(byId.get("font:lilita_one")?.summary).toContain("Reserved Font Name Lilita");

    const licensingDoc = await readBundledLicense("licensing-overview", options);
    expect(licensingDoc.content).toContain("nineteen decorative name fonts");
    expect(licensingDoc.content).toContain("Rubik Moonrocks");

    const gplDoc = await readBundledLicense("gpl-3.0", options);
    expect(gplDoc.content).toContain("GNU GENERAL PUBLIC LICENSE");

    const chiptuneDoc = await readBundledLicense("chiptune3", options);
    expect(chiptuneDoc.license).toBe("MIT");
    expect(chiptuneDoc.content).toContain("libopenmpt");

    const openmptDoc = await readBundledLicense("libopenmpt", options);
    expect(openmptDoc.license).toBe("BSD-3-Clause");
    expect(openmptDoc.content).toContain("0.8.7+r25325.pkg");
    expect(openmptDoc.content).toContain("OpenMPT Project Developers");
    expect(openmptDoc.content).toContain("--- Credits ---");

    const elementDoc = await readBundledLicense("element-web-scroll-panel", options);
    expect(elementDoc.content).toContain("New Vector Ltd.");

    const ffmpegDoc = await readBundledLicense("ffmpeg-readme", options);
    expect(ffmpegDoc.content).toContain("FFmpeg 8.1.4");

    const sharpDoc = await readBundledLicense("sharp-libvips", options);
    expect(sharpDoc.content).toContain("vips 8.18.7");

    const exiv2Doc = await readBundledLicense("exiv2-readme", options);
    expect(exiv2Doc.content).toContain("Exiv2 0.28.9");

    const urlTrackingDoc = await readBundledLicense("url-tracking-readme", options);
    expect(urlTrackingDoc.content).toContain("AdGuard URL Tracking filter");

    const fontDoc = await readBundledLicense("font:rubik_moonrocks", options);
    expect(fontDoc.title).toBe("Rubik Moonrocks");
    expect(fontDoc.content).toContain("SIL OPEN FONT LICENSE Version 1.1");

    const npmEntries = entries.filter((entry) => entry.category === "npm" && entry.id.startsWith("npm:"));
    expect(npmEntries.length).toBeGreaterThanOrEqual(200);
    const dompurifyEntry = npmEntries.find((entry) => entry.title === "dompurify");
    expect(dompurifyEntry?.direct).toBe(true);
    expect(dompurifyEntry?.license).toBe("(MPL-2.0 OR Apache-2.0)");
    const scriptletsEntry = npmEntries.find((entry) => entry.title === "@adguard/scriptlets");
    expect(scriptletsEntry?.direct).toBe(false);
    expect(scriptletsEntry?.license).toBe("GPL-3.0-only");
    const sharpWinEntry = npmEntries.find((entry) => entry.title === "@img/sharp-win32-x64");
    expect(sharpWinEntry?.license).toBe("Apache-2.0 AND LGPL-3.0-or-later");
    const cliuiEntry = npmEntries.find((entry) => entry.title === "cliui");
    expect(cliuiEntry?.repository).toBeUndefined();
    const dompurifyDoc = await readBundledLicense(dompurifyEntry!.id, options);
    expect(dompurifyDoc.content).toContain("Package:    dompurify");
    expect(dompurifyDoc.content).toContain("Apache-2.0");

    const cargoEntries = entries.filter((entry) => entry.category === "cargo" && entry.id.startsWith("cargo:"));
    expect(cargoEntries.length).toBeGreaterThanOrEqual(500);
    const livekitCrate = cargoEntries.find((entry) => entry.title === "livekit");
    expect(livekitCrate?.path).toBe("patches/livekit-0.13.0");
    const livekitCrateDoc = await readBundledLicense(livekitCrate!.id, options);
    expect(livekitCrateDoc.content).toContain("Source:     patches/livekit-0.13.0");

    const npmSummaryDoc = await readBundledLicense("inventory:npm", options);
    expect(npmSummaryDoc.content).toContain("electron 45.8.0");
    const cargoSummaryDoc = await readBundledLicense("inventory:cargo", options);
    expect(cargoSummaryDoc.content).toContain("matrix-sdk");
  });

  it("resolves packaged resources and summarizes LICENSES.chromium.html as bounded plain text", async () => {
    const appOutDir = createTempDir("tungstn-packaged-licenses-");
    const resourcesPath = path.join(appOutDir, "resources");
    const appPath = path.join(resourcesPath, "app");
    const licensesDir = path.join(resourcesPath, "licenses");

    mkdirSync(path.join(licensesDir, "LICENSES", "exiv2"), { recursive: true });
    mkdirSync(path.join(licensesDir, "url-tracking"), { recursive: true });
    mkdirSync(path.join(licensesDir, "username-fonts", "bungee"), { recursive: true });
    mkdirSync(path.join(appPath, "dist", "chiptune3"), { recursive: true });

    writeFileSync(path.join(licensesDir, "LICENSING.md"), "# Packaged Licensing\nGPL-3.0-only\n");
    writeFileSync(path.join(licensesDir, "LICENSE"), "GNU GENERAL PUBLIC LICENSE\nVersion 3\n");
    writeFileSync(path.join(licensesDir, "LICENSES", "Apache-2.0.txt"), "Apache License Version 2.0\n");
    writeFileSync(path.join(licensesDir, "LICENSES", "AdGuard-tsurlfilter-GPL-3.0.txt"), "AdGuard GPL-3.0\n");
    writeFileSync(path.join(licensesDir, "LICENSES", "exiv2", "README.txt"), "Packaged Exiv2 README\n");
    writeFileSync(path.join(licensesDir, "url-tracking", "LICENSE"), "Packaged URL Tracking GPL\n");
    writeFileSync(path.join(licensesDir, "url-tracking", "README.md"), "Packaged URL Tracking README\n");
    writeFileSync(path.join(appPath, "dist", "chiptune3", "LICENSE"), "Packaged chiptune3 MIT\n");
    writeFileSync(
      path.join(licensesDir, "username-fonts", "manifest.json"),
      JSON.stringify([
        { id: "bungee", family: "Bungee", copyright: "Copyright 2023 The Bungee Project Authors" },
        { id: "../../evil", family: "Traversal Attempt", copyright: "Ignored" },
      ]),
    );
    writeFileSync(path.join(licensesDir, "username-fonts", "bungee", "OFL.txt"), "Packaged Bungee OFL\n");
    writeFileSync(path.join(appOutDir, "LICENSE.electron.txt"), "Copyright (c) Electron contributors\nMIT License\n");

    const products = Array.from({ length: 240 }, (_, index) => (
      `<div class="product"><span class="title">Component &amp; Lib #${index + 1}</span>`
      + "<div class=\"license\"><pre>Verbose license body</pre></div></div>\n"
    )).join("");
    writeFileSync(
      path.join(appOutDir, "LICENSES.chromium.html"),
      `<!doctype html><html><body>${products}</body></html>`,
    );

    const packagedOptions: BundledLicenseLocatorOptions = {
      isPackaged: true,
      resourcesPath,
      appPath,
      electronDir: path.join(appPath, "electron-dist"),
    };

    const entries = await listBundledLicenses(packagedOptions);
    const byId = new Map(entries.map((entry) => [entry.id, entry]));

    expect(byId.get("licensing-overview")?.available).toBe(true);
    expect(byId.get("chiptune3")?.available).toBe(true);
    expect(byId.get("font:bungee")?.available).toBe(true);
    expect(byId.get("font:bungee")?.summary).toContain("Copyright 2023 The Bungee Project Authors");
    expect(byId.has("font:../../evil")).toBe(false);
    expect(byId.get("electron-chromium")?.available).toBe(true);

    const licensingDoc = await readBundledLicense("licensing-overview", packagedOptions);
    expect(licensingDoc.content).toContain("# Packaged Licensing");

    const chiptuneDoc = await readBundledLicense("chiptune3", packagedOptions);
    expect(chiptuneDoc.content).toBe("Packaged chiptune3 MIT\n");

    const chromiumDoc = await readBundledLicense("electron-chromium", packagedOptions);
    expect(chromiumDoc.truncated).toBe(true);
    expect(chromiumDoc.content).toContain("Extracted Chromium third-party components: 240");
    expect(chromiumDoc.content).toContain("Copyright (c) Electron contributors");
    expect(chromiumDoc.content).toContain("Component & Lib #1");
    expect(chromiumDoc.content).toContain("Component & Lib #200");
    expect(chromiumDoc.content).not.toContain("Component & Lib #201");
    expect(chromiumDoc.content).toContain("… and 40 additional components listed in LICENSES.chromium.html.");
    expect(chromiumDoc.content).not.toContain("<div");
    expect(chromiumDoc.content).not.toContain("<span");
    expect(chromiumDoc.content).not.toContain("<!doctype html>");
  });

  it("strictly rejects arbitrary, traversal, and non-string notice IDs", async () => {
    const options = devOptions();
    const invalidIds: unknown[] = [
      "../package.json",
      "../../etc/passwd",
      "/etc/passwd",
      "LICENSING.md",
      "font:../manifest.json",
      "font:../../package.json",
      "font:unknown_font",
      "npm:../package.json@1.0.0",
      "npm:@scope/../../evil@1.0.0",
      "cargo:../Cargo.toml@0.1.0",
      "cargo:bad name@1.0.0",
      `npm:${"a".repeat(300)}@1.0.0`,
      "inventory:../secret",
      "",
      null,
      undefined,
      42,
      { id: "gpl-3.0" },
    ];

    for (const badId of invalidIds) {
      expect(isAllowedBundledLicenseId(badId)).toBe(false);
      await expect(readBundledLicense(badId, options)).rejects.toThrow("Unknown bundled license notice");
    }

    // Well-formed but absent package IDs must also be rejected when read.
    await expect(readBundledLicense("npm:nonexistent-pkg@9.9.9", options)).rejects.toThrow(
      "Unknown bundled license notice",
    );
    await expect(readBundledLicense("cargo:nonexistent-crate@9.9.9", options)).rejects.toThrow(
      "Unknown bundled license notice",
    );
  });

  it("blocks symlinks escaping the bundled licenses root", async () => {
    const sandbox = createTempDir("tungstn-symlink-licenses-");
    const secretFile = path.join(sandbox, "secret.txt");
    const resourcesPath = path.join(sandbox, "resources");
    const bungeeDir = path.join(resourcesPath, "licenses", "username-fonts", "bungee");
    mkdirSync(bungeeDir, { recursive: true });
    writeFileSync(secretFile, "DO NOT EXPOSE");
    symlinkSync(secretFile, path.join(bungeeDir, "OFL.txt"));

    const packagedOptions: BundledLicenseLocatorOptions = {
      isPackaged: true,
      resourcesPath,
      appPath: path.join(resourcesPath, "app"),
      electronDir: path.join(resourcesPath, "app", "electron-dist"),
    };

    const entries = await listBundledLicenses(packagedOptions);
    const bungee = entries.find((entry) => entry.id === "font:bungee");
    expect(bungee?.available).toBe(false);
    await expect(readBundledLicense("font:bungee", packagedOptions)).rejects.toThrow(
      "Bundled font license notice is unavailable: bungee",
    );
  });

  it("extracts Chromium component titles even when a 256 KB stream chunk splits inside </span> or <span", async () => {
    const appOutDir = createTempDir("tungstn-chromium-chunk-boundary-");
    const resourcesPath = path.join(appOutDir, "resources");
    const appPath = path.join(resourcesPath, "app");
    mkdirSync(appPath, { recursive: true });

    const chunkSize = 256 * 1024;
    const prefix = "<!doctype html><html><body>";
    const splitClosingEntry = '<div class="product"><span class="title">ChunkBoundaryClosingTitle</span></div>';
    const splitAt = splitClosingEntry.indexOf("</span>") + 5; // splits inside "</spa|n>"
    const pad1 = " ".repeat(chunkSize - prefix.length - splitAt);

    const splitOpeningEntry = '<div class="product"><span class="title">ChunkBoundaryOpeningTitle</span></div>';
    const openSplitAt = splitOpeningEntry.indexOf("<span") + 3; // splits inside "<sp|an"
    const consumedAfterFirst = splitClosingEntry.length - splitAt;
    const pad2 = " ".repeat(chunkSize - consumedAfterFirst - openSplitAt);

    const html = `${prefix}${pad1}${splitClosingEntry}${pad2}${splitOpeningEntry}`
      + '<div class="product"><span class="title">AfterBoundaryTitle</span></div></body></html>';
    writeFileSync(path.join(appOutDir, "LICENSES.chromium.html"), html);

    const packagedOptions: BundledLicenseLocatorOptions = {
      isPackaged: true,
      resourcesPath,
      appPath,
      electronDir: path.join(appPath, "electron-dist"),
    };

    const chromiumDoc = await readBundledLicense("electron-chromium", packagedOptions);
    expect(chromiumDoc.content).toContain("Extracted Chromium third-party components: 3");
    expect(chromiumDoc.content).toContain("• ChunkBoundaryClosingTitle");
    expect(chromiumDoc.content).toContain("• ChunkBoundaryOpeningTitle");
    expect(chromiumDoc.content).toContain("• AfterBoundaryTitle");
  });

  it("preserves chunk-split Chromium titles when Unicode U+0130 precedes the tag in the tail window", async () => {
    const appOutDir = createTempDir("tungstn-chromium-u0130-");
    const resourcesPath = path.join(appOutDir, "resources");
    const appPath = path.join(resourcesPath, "app");
    mkdirSync(appPath, { recursive: true });

    const chunkSize = 256 * 1024;
    const prefix = "<!doctype html><html><body>";
    const before = "Copyright İstanbul ";
    const tag = '<div class="product"><span class="title">DottedIComponent</span></div>';
    const splitAt = tag.indexOf("</span>") + 5;
    const pad = " ".repeat(chunkSize - Buffer.byteLength(prefix + before, "utf8") - splitAt);
    writeFileSync(
      path.join(appOutDir, "LICENSES.chromium.html"),
      `${prefix}${pad}${before}${tag}</body></html>`,
      "utf8",
    );

    const packagedOptions: BundledLicenseLocatorOptions = {
      isPackaged: true,
      resourcesPath,
      appPath,
      electronDir: path.join(appPath, "electron-dist"),
    };

    const chromiumDoc = await readBundledLicense("electron-chromium", packagedOptions);
    expect(chromiumDoc.content).toContain("Extracted Chromium third-party components: 1");
    expect(chromiumDoc.content).toContain("• DottedIComponent");
  });
});
