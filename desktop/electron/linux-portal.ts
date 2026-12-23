import { app } from "electron";
import { execFile, spawnSync } from "child_process";
import { randomUUID } from "node:crypto";
import fs from "fs";
import path from "path";

const DESKTOP_CONTROL_CHARS = /[\r\n\0]/;

interface LinuxPortalAppInfoOptions {
  appDisplayName: string;
  desktopRoot: string;
  isDev: boolean;
  linuxPortalAppId: string;
  linuxPortalDesktopFileName: string;
  ssoRedirectMimeType: string;
}

export function ensureLinuxPortalAppInfo(
  options: LinuxPortalAppInfoOptions,
): void {
  if (process.platform !== "linux") return;

  process.env.CHROME_DESKTOP = options.linuxPortalDesktopFileName;

  // xdg-desktop-portal's host-app registry only accepts app IDs that resolve
  // to a desktop entry in the user's application data paths.
  const applicationsDir = path.join(linuxDataHome(), "applications");
  const desktopFilePath = path.join(
    applicationsDir,
    options.linuxPortalDesktopFileName,
  );
  const existing = findLinuxDesktopEntry(options.linuxPortalDesktopFileName);
  if (existing && (existing !== desktopFilePath || !isGeneratedEntry(existing))) {
    registerLinuxSchemeHandler(options.linuxPortalDesktopFileName, options.ssoRedirectMimeType);
    return;
  }
  if (
    DESKTOP_CONTROL_CHARS.test(options.appDisplayName)
    || DESKTOP_CONTROL_CHARS.test(options.linuxPortalAppId)
    || DESKTOP_CONTROL_CHARS.test(options.linuxPortalDesktopFileName)
    || DESKTOP_CONTROL_CHARS.test(options.ssoRedirectMimeType)
  ) {
    console.warn("[electron] Refusing to write Linux portal desktop entry with control characters");
    return;
  }
  const rawAppImage = process.env.APPIMAGE;
  const outerImage = !options.isDev
    && rawAppImage
    && !DESKTOP_CONTROL_CHARS.test(rawAppImage)
    && path.isAbsolute(rawAppImage)
    ? rawAppImage
    : undefined;
  let iconPath = options.isDev
    ? path.join(options.desktopRoot, "assets/icons/linux-512x512.png")
    : path.join(process.resourcesPath, "icons", "linux-512x512.png");
  if (DESKTOP_CONTROL_CHARS.test(iconPath)) {
    iconPath = "";
  }
  if (outerImage && iconPath) {
    const persistent = path.join(linuxDataHome(), "icons", "hicolor", "512x512", "apps", options.linuxPortalAppId + ".png");
    if (DESKTOP_CONTROL_CHARS.test(persistent)) {
      iconPath = "";
    } else {
      const temporary = `${persistent}.${randomUUID()}.tmp`;
      try {
        fs.mkdirSync(path.dirname(persistent), { recursive: true });
        const bytes = fs.readFileSync(iconPath);
        const fd = fs.openSync(temporary, "wx", 0o600);
        try {
          fs.writeFileSync(fd, bytes);
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        fs.renameSync(temporary, persistent);
        iconPath = persistent;
      } catch {
        iconPath = "";
      } finally {
        fs.rmSync(temporary, { force: true });
      }
    }
  }
  const iconLine = iconPath && !DESKTOP_CONTROL_CHARS.test(iconPath) && fs.existsSync(iconPath)
    ? `Icon=${iconPath}\n`
    : "";
  const execArgs = options.isDev
    ? [app.getPath("exe"), app.getAppPath(), "%u"]
    : [outerImage || app.getPath("exe"), "%u"];
  if (execArgs.some((arg) => DESKTOP_CONTROL_CHARS.test(arg))) {
    console.warn("[electron] Refusing to write Linux portal desktop entry with unsafe Exec argument");
    return;
  }
  const desktopEntry = [
    "[Desktop Entry]",
    "Type=Application",
    `Name=${options.appDisplayName}`,
    `Exec=${execArgs.map((arg, index) => index === execArgs.length - 1 ? "%u" : quoteDesktopExecArg(arg)).join(" ")}`,
    iconLine.trimEnd(),
    "Terminal=false",
    "NoDisplay=true",
    `MimeType=${options.ssoRedirectMimeType};`,
    `StartupWMClass=${options.linuxPortalAppId}`,
    "X-Tungstn-Generated=true",
    "",
  ]
    .filter((line) => line.length > 0)
    .join("\n");
  if (existing && linuxDesktopEntryContentMatches(existing, desktopEntry)) {
    registerLinuxSchemeHandler(
      options.linuxPortalDesktopFileName,
      options.ssoRedirectMimeType,
    );
    return;
  }

  try {
    fs.mkdirSync(applicationsDir, { recursive: true });
    fs.writeFileSync(desktopFilePath, desktopEntry, {
      encoding: "utf8",
      mode: 0o644,
    });
    console.log("[electron] Registered Linux portal app info:", desktopFilePath);
    refreshLinuxDesktopEntryCache();
    registerLinuxSchemeHandler(
      options.linuxPortalDesktopFileName,
      options.ssoRedirectMimeType,
    );
  } catch (error) {
    console.warn(
      "[electron] Failed to register Linux portal app info:",
      error instanceof Error ? error.message : error,
    );
  }
}

function isGeneratedEntry(file: string): boolean {
  try { return /^X-Tungstn-Generated=true$/m.test(fs.readFileSync(file, "utf8")); }
  catch { return false; }
}

function linuxDesktopEntryContentMatches(
  desktopFilePath: string,
  expectedContent: string,
): boolean {
  try {
    return (
      fs.readFileSync(desktopFilePath, "utf8").trim() ===
      expectedContent.trim()
    );
  } catch {
    return false;
  }
}

function refreshLinuxDesktopEntryCache(): void {
  const desktopNames = [
    process.env.XDG_CURRENT_DESKTOP,
    process.env.DESKTOP_SESSION,
  ]
    .filter(Boolean)
    .join(":")
    .toLowerCase();
  if (process.env.KDE_FULL_SESSION !== "true" && !desktopNames.includes("kde")) {
    return;
  }

  execFile("kbuildsycoca6", [], { windowsHide: true }, (error) => {
    if (!error) return;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return;
    console.warn(
      "[electron] Failed to refresh KDE desktop entry cache:",
      error.message,
    );
  });
}

export function registerLinuxSchemeHandler(
  desktopFileName: string,
  ssoRedirectMimeType: string,
): boolean {
  if (process.platform !== "linux") return false;

  const result = spawnSync(
    "xdg-mime",
    ["default", desktopFileName, ssoRedirectMimeType],
    {
      windowsHide: true,
      stdio: "ignore",
    },
  );

  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      console.warn(
        "[electron] Failed to register SSO scheme handler:",
        result.error.message,
      );
    }
    return false;
  }

  if (result.status !== 0) {
    console.warn(
      `[electron] Failed to register SSO scheme handler with xdg-mime (exit ${result.status}).`,
    );
    return false;
  }

  return true;
}

function findLinuxDesktopEntry(fileName: string): string | null {
  for (const dataDir of linuxDataDirs()) {
    const desktopFilePath = path.join(dataDir, "applications", fileName);
    if (fs.existsSync(desktopFilePath)) return desktopFilePath;
  }
  return null;
}

function linuxDataDirs(): string[] {
  const dirs = [linuxDataHome()];
  const rawDataDirs = process.env.XDG_DATA_DIRS?.trim();
  const systemDataDirs = rawDataDirs
    ? rawDataDirs.split(":")
    : ["/usr/local/share", "/usr/share"];
  for (const dir of systemDataDirs) {
    if (dir && !dirs.includes(dir)) dirs.push(dir);
  }
  return dirs;
}

function linuxDataHome(): string {
  const raw = process.env.XDG_DATA_HOME?.trim();
  if (raw && !DESKTOP_CONTROL_CHARS.test(raw) && path.isAbsolute(raw)) {
    return raw;
  }
  return path.join(app.getPath("home"), ".local", "share");
}

function quoteDesktopExecArg(arg: string): string {
  return `"${arg.replaceAll("%", "%%").replace(/["`$\\]/g, "\\$&")}"`;
}
