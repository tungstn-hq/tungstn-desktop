import path from "node:path";
import type {
  TransparentMaterialCapabilities,
} from "./preload-api";

export const WINDOWS_11_22H2_MIN_BUILD = 22621;
export const TRANSPARENT_WINDOW_BACKGROUND = "#00000000";

export interface WindowsVersion {
  major: number;
  minor: number;
  build: number;
}

export interface InitialWindowAppearance {
  backgroundColor: string;
  vibrancy?: "sidebar";
  visualEffectState?: "followWindow";
  backgroundMaterial?: "acrylic";
  /** True only on Linux native Wayland when experimental transparent material is enabled. */
  transparent?: boolean;
  /** False only when transparent is true on Linux Wayland, avoiding CSD shadow artifacts. */
  frame?: boolean;
  hasShadow?: boolean;
}

export interface DetectTransparentMaterialOptions {
  platform: NodeJS.Platform | "other";
  osRelease?: string;
  isWaylandSession?: boolean;
  isForcedX11?: boolean;
  windowTransparent?: boolean;
}

export interface TransparentMaterialEffectiveInput {
  requested: boolean;
  capabilities: TransparentMaterialCapabilities;
  prefersReducedTransparency: boolean;
  inForcedColorsMode: boolean;
}

export interface ResolveInitialWindowAppearanceInput
  extends TransparentMaterialEffectiveInput {
  opaqueBackgroundHex: string;
}

export interface RelaunchOptionsInput {
  isDev: boolean;
  platform: NodeJS.Platform;
  appImagePath?: string;
  argv: readonly string[];
}

export function parseWindowsBuildNumber(osRelease: string): WindowsVersion | null {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(osRelease.trim());
  if (!match) return null;
  const major = Number.parseInt(match[1] ?? "", 10);
  const minor = Number.parseInt(match[2] ?? "", 10);
  const build = Number.parseInt(match[3] ?? "", 10);
  if (
    !Number.isSafeInteger(major)
    || !Number.isSafeInteger(minor)
    || !Number.isSafeInteger(build)
  ) {
    return null;
  }
  return { major, minor, build };
}

export function isWindows11AcrylicSupported(osRelease: string): boolean {
  const version = parseWindowsBuildNumber(osRelease);
  if (!version) return false;
  return version.major > 10 || (version.major === 10 && version.build >= WINDOWS_11_22H2_MIN_BUILD);
}

export function detectTransparentMaterialCapabilities(
  options: DetectTransparentMaterialOptions,
): TransparentMaterialCapabilities {
  if (options.platform === "darwin") {
    return {
      supported: true,
      experimental: false,
      backend: "macos-vibrancy",
      requiresRestart: false,
      windowTransparent: false,
    };
  }

  if (
    options.platform === "win32"
    && typeof options.osRelease === "string"
    && isWindows11AcrylicSupported(options.osRelease)
  ) {
    return {
      supported: true,
      experimental: false,
      backend: "windows-acrylic",
      requiresRestart: false,
      windowTransparent: false,
    };
  }

  if (
    options.platform === "linux"
    && Boolean(options.isWaylandSession)
    && !options.isForcedX11
  ) {
    return {
      supported: true,
      experimental: true,
      backend: "linux-wayland-alpha",
      requiresRestart: true,
      windowTransparent: Boolean(options.windowTransparent),
    };
  }

  return {
    supported: false,
    experimental: false,
    backend: "unsupported",
    requiresRestart: false,
    windowTransparent: false,
  };
}

export function isTransparentMaterialEffective(
  input: TransparentMaterialEffectiveInput,
): boolean {
  return (
    input.requested
    && input.capabilities.supported
    && !input.prefersReducedTransparency
    && !input.inForcedColorsMode
  );
}

export function resolveInitialWindowAppearance(
  input: ResolveInitialWindowAppearanceInput,
): InitialWindowAppearance {
  if (!isTransparentMaterialEffective(input)) {
    return { backgroundColor: input.opaqueBackgroundHex };
  }

  switch (input.capabilities.backend) {
    case "macos-vibrancy":
      return {
        backgroundColor: TRANSPARENT_WINDOW_BACKGROUND,
        vibrancy: "sidebar",
        visualEffectState: "followWindow",
      };
    case "windows-acrylic":
      return {
        backgroundColor: TRANSPARENT_WINDOW_BACKGROUND,
        backgroundMaterial: "acrylic",
      };
    case "linux-wayland-alpha":
      return {
        backgroundColor: TRANSPARENT_WINDOW_BACKGROUND,
        transparent: true,
        frame: false,
        hasShadow: false,
      };
    case "unsupported":
      return { backgroundColor: input.opaqueBackgroundHex };
  }
}

export function resolveRelaunchOptions(
  input: RelaunchOptionsInput,
): { execPath: string; args: string[] } | undefined {
  if (
    !input.isDev
    && input.platform === "linux"
    && typeof input.appImagePath === "string"
    && path.posix.isAbsolute(input.appImagePath)
  ) {
    return {
      execPath: input.appImagePath,
      args: input.argv.slice(1).filter((arg) => arg !== "--appimage-extract-and-run"),
    };
  }
  return undefined;
}
