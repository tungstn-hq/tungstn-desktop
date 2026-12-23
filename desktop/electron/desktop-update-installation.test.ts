import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  appPath: "",
  exePath: "",
  isPackaged: true,
  isInApplicationsFolder: true,
  version: "1.0.0",
  regStdoutByHive: new Map<string, string>(),
}));

vi.mock("electron", () => ({
  app: {
    get isPackaged() { return state.isPackaged; },
    getAppPath: () => state.appPath,
    getPath: () => state.exePath,
    getVersion: () => state.version,
    isInApplicationsFolder: () => state.isInApplicationsFolder,
  },
}));

vi.mock("node:child_process", () => ({
  execFile: (
    _cmd: string,
    args: string[],
    _options: unknown,
    callback: (error: Error | null, result?: { stdout: string; stderr: string }) => void,
  ) => {
    const hive = args[1]?.startsWith("HKCU\\") ? "HKCU" : "HKLM";
    const stdout = state.regStdoutByHive.get(hive);
    if (stdout) {
      callback(null, { stdout, stderr: "" });
    } else {
      callback(new Error("not found"));
    }
  },
}));

import { installedUpdateTarget } from "./desktop-update-installation";

const { publicKey } = generateKeyPairSync("ed25519");
const releaseKey = publicKey.export({ format: "der", type: "spki" }).toString("base64");
const publisher = "CN=Tungstn Example, O=Tungstn, C=US";

let tempDir = "";
const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
const originalArch = Object.getOwnPropertyDescriptor(process, "arch")!;
const originalResourcesPath = Object.getOwnPropertyDescriptor(process, "resourcesPath");

function setPlatformArch(platform: string, arch: string, resourcesPath: string) {
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  Object.defineProperty(process, "arch", { value: arch, configurable: true });
  Object.defineProperty(process, "resourcesPath", { value: resourcesPath, configurable: true });
}

function writeInstalledFiles(tungstnUpdate: Record<string, unknown>, appUpdateYml: string) {
  state.appPath = path.join(tempDir, "app");
  const resources = path.join(tempDir, "resources");
  mkdirSync(state.appPath, { recursive: true });
  mkdirSync(resources, { recursive: true });
  writeFileSync(path.join(state.appPath, "package.json"), JSON.stringify({ tungstnUpdate }));
  writeFileSync(path.join(resources, "app-update.yml"), appUpdateYml);
  return resources;
}

beforeEach(() => {
  tempDir = mkdtempSync(path.join(os.tmpdir(), "update-install-target-"));
  state.isPackaged = true;
  state.isInApplicationsFolder = true;
  state.version = "1.0.0";
  state.regStdoutByHive.clear();
});

afterEach(() => {
  Object.defineProperty(process, "platform", originalPlatform);
  Object.defineProperty(process, "arch", originalArch);
  if (originalResourcesPath) {
    Object.defineProperty(process, "resourcesPath", originalResourcesPath);
  }
  rmSync(tempDir, { recursive: true, force: true });
});

describe("installedUpdateTarget", () => {
  it("allows Windows ed25519 per-user installations without publisher and rejects machine-wide installs", async () => {
    const installDir = path.join(tempDir, "Tungstn Desktop");
    mkdirSync(installDir);
    state.exePath = path.join(installDir, "Tungstn Desktop.exe");
    const resources = writeInstalledFiles({
      repository: "tungstn-hq/tungstn-desktop",
      platform: "win32",
      arch: "x64",
      releasePublicKey: releaseKey,
      linuxPublicKey: releaseKey,
      signingMode: "ed25519",
      quitInstall: true,
    }, "provider: github\nowner: tungstn-hq\nrepo: tungstn-desktop\n");
    setPlatformArch("win32", "x64", resources);

    state.regStdoutByHive.set("HKCU", `    InstallLocation    REG_SZ    ${installDir}\n`);
    const userResult = await installedUpdateTarget();
    expect(userResult.release).toMatchObject({
      platform: "win32",
      signingMode: "ed25519",
      windowsScope: "user",
      releasePublicKey: releaseKey,
      linuxPublicKey: releaseKey,
      publisher: undefined,
      quitInstall: true,
    });

    state.regStdoutByHive.clear();
    state.regStdoutByHive.set("HKLM", `    InstallLocation    REG_SZ    ${installDir}\n`);
    const machineResult = await installedUpdateTarget();
    expect(machineResult).toEqual({ repository: "tungstn-hq/tungstn-desktop", guidance: "administrator" });
  });

  it("enforces publisher matching in Windows authenticode mode (including default when signingMode is omitted)", async () => {
    const installDir = path.join(tempDir, "Tungstn Desktop");
    mkdirSync(installDir);
    state.exePath = path.join(installDir, "Tungstn Desktop.exe");
    const resources = writeInstalledFiles({
      repository: "tungstn-hq/tungstn-desktop",
      platform: "win32",
      arch: "x64",
      linuxPublicKey: releaseKey,
      publisher,
      quitInstall: true,
    }, `provider: github\nowner: tungstn-hq\nrepo: tungstn-desktop\npublisherName:\n  - "${publisher}"\n`);
    setPlatformArch("win32", "x64", resources);
    state.regStdoutByHive.set("HKLM", `    InstallLocation    REG_SZ    ${installDir}\n`);

    const authResult = await installedUpdateTarget();
    expect(authResult.release).toMatchObject({
      platform: "win32",
      signingMode: "authenticode",
      windowsScope: "machine",
      publisher,
      releasePublicKey: releaseKey,
      quitInstall: false,
    });

    writeFileSync(path.join(resources, "app-update.yml"), "provider: github\nowner: tungstn-hq\nrepo: tungstn-desktop\n");
    expect(await installedUpdateTarget()).toEqual({ repository: "tungstn-hq/tungstn-desktop", guidance: "administrator" });
  });

  it("resolves macOS adhoc and developer-id signing modes and rejects invalid keys or modes", async () => {
    const appsDir = path.join(tempDir, "Applications");
    const macOsDir = path.join(appsDir, "Tungstn Desktop.app", "Contents", "MacOS");
    mkdirSync(macOsDir, { recursive: true });
    state.exePath = path.join(macOsDir, "Tungstn Desktop");

    const resources = writeInstalledFiles({
      repository: "tungstn-hq/tungstn-desktop",
      platform: "darwin",
      arch: "arm64",
      releasePublicKey: releaseKey,
      linuxPublicKey: releaseKey,
      signingMode: "adhoc",
      quitInstall: true,
    }, "provider: github\nowner: tungstn-hq\nrepo: tungstn-desktop\n");
    setPlatformArch("darwin", "arm64", resources);

    const adhocResult = await installedUpdateTarget();
    expect(adhocResult.release).toMatchObject({
      platform: "darwin",
      signingMode: "adhoc",
      location: path.join(appsDir, "Tungstn Desktop.app"),
      releasePublicKey: releaseKey,
    });

    // Invalid public key fails closed.
    writeInstalledFiles({
      repository: "tungstn-hq/tungstn-desktop",
      platform: "darwin",
      arch: "arm64",
      releasePublicKey: "not-a-valid-key",
      signingMode: "adhoc",
    }, "provider: github\nowner: tungstn-hq\nrepo: tungstn-desktop\n");
    expect(await installedUpdateTarget()).toEqual({ repository: "tungstn-hq/tungstn-desktop", guidance: "installer" });

    // Unknown signing mode fails closed.
    writeInstalledFiles({
      repository: "tungstn-hq/tungstn-desktop",
      platform: "darwin",
      arch: "arm64",
      releasePublicKey: releaseKey,
      signingMode: "unsigned",
    }, "provider: github\nowner: tungstn-hq\nrepo: tungstn-desktop\n");
    expect(await installedUpdateTarget()).toEqual({ repository: "tungstn-hq/tungstn-desktop", guidance: "installer" });
  });
});
