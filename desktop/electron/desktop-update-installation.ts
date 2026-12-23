import { app } from "electron";
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  distributionRepo,
  fullWindowsPublisher,
  readPublicKey,
  readSigningMode,
  stableVersion,
  targets,
  type ReleasePlatform,
  type ReleaseSigningMode,
} from "../shared/desktop-release.cjs";
import type { InstallGuidance } from "./desktop-update-types";

export interface InstalledRelease {
  repository: string;
  platform: ReleasePlatform;
  arch: string;
  releasePublicKey: string;
  linuxPublicKey: string;
  signingMode: ReleaseSigningMode;
  publisher?: string;
  quitInstall: boolean;
  location: string;
  windowsScope?: "user" | "machine";
}
export interface Installation { release?: InstalledRelease; guidance?: InstallGuidance; repository?: string }

async function registeredWindowsScope(directory: string): Promise<"user" | "machine" | null> {
  // electron-builder's UUIDv5 for chat.tungstn.desktop, also used by legacy NSIS installers.
  const key = "\\Software\\e64b67b1-7f99-58a3-89b3-06a7b2c47917";
  const reg = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "reg.exe");
  for (const hive of ["HKCU", "HKLM"]) {
    try {
      const result = await promisify(execFile)(reg, ["query", hive + key, "/v", "InstallLocation", "/reg:64"], { windowsHide: true });
      const value = /^\s*InstallLocation\s+REG_SZ\s+(.+?)\s*$/im.exec(result.stdout)?.[1];
      if (value && path.resolve(value).toLowerCase() === directory.toLowerCase()) return hive === "HKCU" ? "user" : "machine";
    } catch { /* The other registry hive can own this installation. */ }
  }
  return null;
}

export async function installedUpdateTarget(): Promise<Installation> {
  if (!app.isPackaged) return { guidance: "development" };
  const platform = process.platform as ReleasePlatform;
  const pkg = JSON.parse(await fs.promises.readFile(path.join(app.getAppPath(), "package.json"), "utf8"));
  const config = pkg.tungstnUpdate;
  const repository = config && distributionRepo(config.repository);
  if (process.env.SNAP || process.env.FLATPAK_ID || process.mas || process.windowsStore) return { repository, guidance: "packageManager" };
  if (!config || !targets[platform] || config.platform !== platform || targets[platform].arch !== process.arch
    || config.arch !== process.arch || !stableVersion(app.getVersion())) return { repository, guidance: "installer" };
  const releasePublicKey = config.releasePublicKey || config.linuxPublicKey;
  let signingMode: ReleaseSigningMode;
  try {
    readPublicKey(releasePublicKey);
    signingMode = readSigningMode(platform, config.signingMode);
  } catch {
    return { repository, guidance: "installer" };
  }
  const feed = require("js-yaml").load(await fs.promises.readFile(path.join(process.resourcesPath, "app-update.yml"), "utf8"));
  if (feed.provider !== "github" || feed.owner + "/" + feed.repo !== repository || feed.private || feed.token) {
    return { repository, guidance: "installer" };
  }
  let location = path.dirname(app.getPath("exe"));
  let windowsScope: InstalledRelease["windowsScope"];
  let publisher: string | undefined;
  let quitInstall = config.quitInstall === true;
  if (platform === "linux") {
    const outer = process.env.APPIMAGE;
    if (!outer || !path.isAbsolute(outer)) return { repository, guidance: "installer" };
    location = outer;
    const image = await fs.promises.lstat(outer);
    if (!image.isFile() || image.uid !== process.getuid?.()) return { repository, guidance: "administrator" };
  } else if (platform === "darwin") {
    location = path.resolve(location, "../..");
    if (!app.isInApplicationsFolder() || location.includes("/AppTranslocation/") || location.startsWith("/Volumes/")) {
      return { repository, guidance: "applications" };
    }
  } else {
    const scope = await registeredWindowsScope(location);
    if (!scope) return { repository, guidance: "installer" };
    if (signingMode === "authenticode") {
      const publishers = Array.isArray(feed.publisherName) ? feed.publisherName : [feed.publisherName];
      if (!fullWindowsPublisher(config.publisher) || !publishers.includes(config.publisher)) return { repository, guidance: "administrator" };
      publisher = config.publisher;
    } else if (scope === "machine") {
      return { repository, guidance: "administrator" };
    }
    windowsScope = scope;
    quitInstall &&= scope === "user";
  }
  try { await fs.promises.access(platform === "win32" ? location : path.dirname(location), fs.constants.W_OK); }
  catch {
    if (platform !== "win32") return { repository, guidance: "administrator" };
    quitInstall = false;
  }
  return {
    repository,
    release: {
      ...config,
      platform,
      releasePublicKey,
      linuxPublicKey: releasePublicKey,
      signingMode,
      publisher,
      location,
      quitInstall,
      windowsScope,
    },
  };
}
