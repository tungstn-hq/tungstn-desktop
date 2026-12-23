import { describe, expect, it } from "vitest";
import {
  detectTransparentMaterialCapabilities,
  isTransparentMaterialEffective,
  isWindows11AcrylicSupported,
  parseWindowsBuildNumber,
  resolveInitialWindowAppearance,
  resolveRelaunchOptions,
  TRANSPARENT_WINDOW_BACKGROUND,
} from "./transparent-material-policy";

describe("transparent-material-policy", () => {
  it("parses Windows OS release strings and gates Acrylic to Windows 11 22H2+ (build 22621+)", () => {
    expect(parseWindowsBuildNumber("10.0.22621")).toEqual({ major: 10, minor: 0, build: 22621 });
    expect(parseWindowsBuildNumber("10.0.26100")).toEqual({ major: 10, minor: 0, build: 26100 });
    expect(parseWindowsBuildNumber("10.0.19045")).toEqual({ major: 10, minor: 0, build: 19045 });
    expect(parseWindowsBuildNumber("not-a-version")).toBeNull();

    expect(isWindows11AcrylicSupported("10.0.22621")).toBe(true);
    expect(isWindows11AcrylicSupported("10.0.26100")).toBe(true);
    expect(isWindows11AcrylicSupported("11.0.1000")).toBe(true);
    expect(isWindows11AcrylicSupported("10.0.22000")).toBe(false);
    expect(isWindows11AcrylicSupported("10.0.19045")).toBe(false);
    expect(isWindows11AcrylicSupported("6.8.12")).toBe(false);
  });

  it("detects platform capabilities across macOS, Windows 11/10, and Linux Wayland/X11", () => {
    expect(
      detectTransparentMaterialCapabilities({ platform: "darwin" }),
    ).toEqual({
      supported: true,
      experimental: false,
      backend: "macos-vibrancy",
      requiresRestart: false,
      windowTransparent: false,
    });

    expect(
      detectTransparentMaterialCapabilities({ platform: "win32", osRelease: "10.0.22621" }),
    ).toEqual({
      supported: true,
      experimental: false,
      backend: "windows-acrylic",
      requiresRestart: false,
      windowTransparent: false,
    });

    expect(
      detectTransparentMaterialCapabilities({ platform: "win32", osRelease: "10.0.19045" }),
    ).toEqual({
      supported: false,
      experimental: false,
      backend: "unsupported",
      requiresRestart: false,
      windowTransparent: false,
    });

    expect(
      detectTransparentMaterialCapabilities({
        platform: "linux",
        isWaylandSession: true,
        isForcedX11: false,
        windowTransparent: true,
      }),
    ).toEqual({
      supported: true,
      experimental: true,
      backend: "linux-wayland-alpha",
      requiresRestart: true,
      windowTransparent: true,
    });

    expect(
      detectTransparentMaterialCapabilities({
        platform: "linux",
        isWaylandSession: true,
        isForcedX11: true,
        windowTransparent: true,
      }),
    ).toEqual({
      supported: false,
      experimental: false,
      backend: "unsupported",
      requiresRestart: false,
      windowTransparent: false,
    });

    expect(
      detectTransparentMaterialCapabilities({
        platform: "linux",
        isWaylandSession: false,
      }),
    ).toEqual({
      supported: false,
      experimental: false,
      backend: "unsupported",
      requiresRestart: false,
      windowTransparent: false,
    });
  });

  it("suppresses effective transparent material under reduced transparency or forced colors", () => {
    const macCaps = detectTransparentMaterialCapabilities({ platform: "darwin" });
    expect(
      isTransparentMaterialEffective({
        requested: true,
        capabilities: macCaps,
        prefersReducedTransparency: false,
        inForcedColorsMode: false,
      }),
    ).toBe(true);

    expect(
      isTransparentMaterialEffective({
        requested: true,
        capabilities: macCaps,
        prefersReducedTransparency: true,
        inForcedColorsMode: false,
      }),
    ).toBe(false);

    expect(
      isTransparentMaterialEffective({
        requested: true,
        capabilities: macCaps,
        prefersReducedTransparency: false,
        inForcedColorsMode: true,
      }),
    ).toBe(false);

    expect(
      isTransparentMaterialEffective({
        requested: false,
        capabilities: macCaps,
        prefersReducedTransparency: false,
        inForcedColorsMode: false,
      }),
    ).toBe(false);
  });

  it("derives initial BrowserWindow options per platform and falls back cleanly when inactive", () => {
    const macCaps = detectTransparentMaterialCapabilities({ platform: "darwin" });
    const win11Caps = detectTransparentMaterialCapabilities({ platform: "win32", osRelease: "10.0.26100" });
    const waylandCaps = detectTransparentMaterialCapabilities({ platform: "linux", isWaylandSession: true });

    expect(
      resolveInitialWindowAppearance({
        opaqueBackgroundHex: "#09090b",
        requested: true,
        capabilities: macCaps,
        prefersReducedTransparency: false,
        inForcedColorsMode: false,
      }),
    ).toEqual({
      backgroundColor: TRANSPARENT_WINDOW_BACKGROUND,
      vibrancy: "sidebar",
      visualEffectState: "followWindow",
    });

    expect(
      resolveInitialWindowAppearance({
        opaqueBackgroundHex: "#09090b",
        requested: true,
        capabilities: win11Caps,
        prefersReducedTransparency: false,
        inForcedColorsMode: false,
      }),
    ).toEqual({
      backgroundColor: TRANSPARENT_WINDOW_BACKGROUND,
      backgroundMaterial: "acrylic",
    });

    expect(
      resolveInitialWindowAppearance({
        opaqueBackgroundHex: "#09090b",
        requested: true,
        capabilities: waylandCaps,
        prefersReducedTransparency: false,
        inForcedColorsMode: false,
      }),
    ).toEqual({
      backgroundColor: TRANSPARENT_WINDOW_BACKGROUND,
      transparent: true,
      frame: false,
      hasShadow: false,
    });

    expect(
      resolveInitialWindowAppearance({
        opaqueBackgroundHex: "#121316",
        requested: false,
        capabilities: waylandCaps,
        prefersReducedTransparency: false,
        inForcedColorsMode: false,
      }),
    ).toEqual({
      backgroundColor: "#121316",
    });

    expect(
      resolveInitialWindowAppearance({
        opaqueBackgroundHex: "#fafafa",
        requested: true,
        capabilities: waylandCaps,
        prefersReducedTransparency: true,
        inForcedColorsMode: false,
      }),
    ).toEqual({
      backgroundColor: "#fafafa",
    });
  });

  it("resolves AppImage relaunch options safely on packaged Linux", () => {
    expect(
      resolveRelaunchOptions({
        isDev: false,
        platform: "linux",
        appImagePath: "/home/alice/Applications/Tungstn.AppImage",
        argv: ["/tmp/.mount_Tungstn/tungstn", "--appimage-extract-and-run", "--ozone-platform=wayland"],
      }),
    ).toEqual({
      execPath: "/home/alice/Applications/Tungstn.AppImage",
      args: ["--ozone-platform=wayland"],
    });

    expect(
      resolveRelaunchOptions({
        isDev: true,
        platform: "linux",
        appImagePath: "/home/alice/Applications/Tungstn.AppImage",
        argv: ["electron", "."],
      }),
    ).toBeUndefined();

    expect(
      resolveRelaunchOptions({
        isDev: false,
        platform: "linux",
        appImagePath: "relative/Tungstn.AppImage",
        argv: ["/usr/bin/tungstn"],
      }),
    ).toBeUndefined();
  });
});
