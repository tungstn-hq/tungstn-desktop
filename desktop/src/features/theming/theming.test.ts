import { describe, expect, it, vi } from "vitest";
import type {
  SystemThemeSnapshot,
  TransparentMaterialCapabilities,
} from "@/core/platform/system-theme";
import { isMachinePreferenceKey, preferenceKeys } from "@/core/preferences/preference-keys";
import { clampOklchToSrgbGamut } from "./derive-system-theme";
import {
  applyResolvedThemeToDocument,
  contrastBetweenOklch,
  deriveAccessiblePrimary,
  oklchStringToRgbTriplet,
  parseCustomThemeColors,
  parseOklch,
  resolveEffectiveThemePolarity,
  resolveTheme,
  resolveTransparentMaterialDocumentState,
  serializeCustomThemeColors,
  subscribeResolvedThemePolarity,
  THEME_COLOR_TOKEN_KEYS,
  THEME_PRESETS,
} from "./index";

const UNSUPPORTED_MATERIAL: TransparentMaterialCapabilities = {
  supported: false,
  experimental: false,
  backend: "unsupported",
  requiresRestart: false,
  windowTransparent: false,
};

describe("theming presets and resolution", () => {
  it("resolves complete dark and light token palettes for every preset", () => {
    for (const preset of THEME_PRESETS) {
      for (const polarity of ["dark", "light"] as const) {
        const resolved = resolveTheme({
          presetId: preset.id,
          polarity,
          useSystemColors: false,
        });
        expect(resolved.presetId).toBe(preset.id);
        expect(resolved.polarity).toBe(polarity);
        expect(resolved.windowBackgroundHex).toMatch(/^#[0-9a-f]{6}$/i);
        for (const key of THEME_COLOR_TOKEN_KEYS) {
          expect(resolved.tokens[key]).toBeTruthy();
        }
      }
    }
  });

  it("guarantees >= 4.5:1 primary button text contrast across rest and hover states for extreme accents", () => {
    const extremeHexes = [
      "#ffff00",
      "#000000",
      "#ffffff",
      "#00ff00",
      "#0000ff",
      "#ff0000",
      "#808080",
      "#ff8800",
      "#00ffff",
      "#ff00ff",
    ];

    for (const polarity of ["dark", "light"] as const) {
      for (const hex of extremeHexes) {
        const derived = deriveAccessiblePrimary(hex, polarity);
        expect(derived, `expected derived primary for ${hex} (${polarity})`).not.toBeNull();
        expect(derived!.primary.c).toBeLessThanOrEqual(0.22 + 1e-6);

        const baseContrast = contrastBetweenOklch(derived!.primary, derived!.foreground);
        const restContrast = contrastBetweenOklch(
          { ...derived!.primary, l: derived!.primary.l * 0.85 },
          derived!.foreground,
        );
        const hoverContrast = contrastBetweenOklch(
          { ...derived!.primary, l: derived!.primary.l * 0.78 },
          derived!.foreground,
        );

        expect(baseContrast, `${hex} ${polarity} base`).toBeGreaterThanOrEqual(4.5);
        expect(restContrast, `${hex} ${polarity} rest`).toBeGreaterThanOrEqual(4.5);
        expect(hoverContrast, `${hex} ${polarity} hover`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("follows precedence: preset -> system colors -> custom overrides -> forced-colors bypass", () => {
    const macSnapshot: SystemThemeSnapshot = {
      platform: "darwin",
      shouldUseDarkColors: true,
      inForcedColorsMode: false,
      shouldUseHighContrastColors: false,
      prefersReducedTransparency: false,
      accentColor: "#ff5500",
      surfaces: {
        windowBackground: "#1b1c20",
        controlBackground: "#25262b",
        underPageBackground: "#141518",
        separator: "#3a3c42",
      },
      supportsSystemColors: true,
      externalTheme: null,
      transparentMaterial: {
        supported: true,
        experimental: false,
        backend: "macos-vibrancy",
        requiresRestart: false,
        windowTransparent: false,
      },
    };

    const withSystem = resolveTheme({
      presetId: "system",
      polarity: "dark",
      useSystemColors: true,
      systemSnapshot: macSnapshot,
    });
    expect(withSystem.windowBackgroundHex).toBe("#1b1c20");
    expect(withSystem.tokens.primary).not.toBe(
      resolveTheme({ presetId: "default", polarity: "dark", useSystemColors: false }).tokens.primary,
    );

    const withCustom = resolveTheme({
      presetId: "system",
      polarity: "dark",
      useSystemColors: true,
      customColors: { primary: "#22C55E", background: "#101820" },
      systemSnapshot: macSnapshot,
    });
    expect(withCustom.windowBackgroundHex).toBe("#101820");
    expect(withCustom.tokens.primary).not.toBe(withSystem.tokens.primary);
    expect(parseOklch(withCustom.tokens.primary)).not.toBeNull();

    const forced = resolveTheme({
      presetId: "glacier",
      polarity: "dark",
      useSystemColors: true,
      customColors: { primary: "#22C55E" },
      systemSnapshot: { ...macSnapshot, inForcedColorsMode: true },
    });
    expect(forced.forcedColorsBypass).toBe(true);
  });

  it("composites translucent macOS separator colors and ignores polarity-mismatched macOS surfaces", () => {
    const macDarkSnapshot: SystemThemeSnapshot = {
      platform: "darwin",
      shouldUseDarkColors: true,
      inForcedColorsMode: false,
      shouldUseHighContrastColors: false,
      prefersReducedTransparency: false,
      accentColor: "#007aff",
      surfaces: {
        windowBackground: "#1e1e1e",
        controlBackground: "#1e1e1e",
        underPageBackground: "#282828",
        separator: "#ffffff19",
      },
      supportsSystemColors: true,
      externalTheme: null,
      transparentMaterial: {
        supported: true,
        experimental: false,
        backend: "macos-vibrancy",
        requiresRestart: false,
        windowTransparent: false,
      },
    };

    const resolvedDark = resolveTheme({
      presetId: "system",
      polarity: "dark",
      useSystemColors: true,
      systemSnapshot: macDarkSnapshot,
    });
    const darkBg = parseOklch(resolvedDark.tokens.background)!;
    const darkCard = parseOklch(resolvedDark.tokens.card)!;
    const darkSidebar = parseOklch(resolvedDark.tokens.sidebar)!;
    const darkBorder = parseOklch(resolvedDark.tokens.border)!;
    expect(darkBorder.l).toBeGreaterThan(0.28);
    expect(darkBorder.l).toBeLessThan(0.38);
    expect(resolvedDark.tokens.input).toBe(resolvedDark.tokens.border);
    expect(darkCard.l - darkBg.l).toBeGreaterThanOrEqual(0.03);
    expect(darkBg.l - darkSidebar.l).toBeGreaterThanOrEqual(0.02);
    expect(darkBorder.l - darkCard.l).toBeGreaterThanOrEqual(0.04);

    const resolvedLight = resolveTheme({
      presetId: "system",
      polarity: "light",
      useSystemColors: true,
      systemSnapshot: {
        ...macDarkSnapshot,
        shouldUseDarkColors: false,
        surfaces: {
          windowBackground: "#ececec",
          controlBackground: "#ffffff",
          underPageBackground: "#969696",
          separator: "#00000019",
        },
      },
    });
    const lightBg = parseOklch(resolvedLight.tokens.background)!;
    const lightCard = parseOklch(resolvedLight.tokens.card)!;
    const lightSidebar = parseOklch(resolvedLight.tokens.sidebar)!;
    const lightBorder = parseOklch(resolvedLight.tokens.border)!;
    expect(lightBorder.l).toBeGreaterThan(0.8);
    expect(lightBorder.l).toBeLessThan(0.92);
    expect(lightCard.l).toBeGreaterThan(lightBg.l + 0.04);
    expect(lightSidebar.l).toBeLessThan(lightBg.l);
    expect(lightSidebar.l).toBeGreaterThan(lightBg.l - 0.05);

    // Fully transparent separator falls back to preset default border.
    const defaultDark = resolveTheme({
      presetId: "default",
      polarity: "dark",
      useSystemColors: false,
    });
    const transparentSep = resolveTheme({
      presetId: "system",
      polarity: "dark",
      useSystemColors: true,
      systemSnapshot: {
        ...macDarkSnapshot,
        surfaces: {
          ...macDarkSnapshot.surfaces,
          separator: "#ffffff00",
        },
      },
    });
    expect(transparentSep.tokens.border).toBe(defaultDark.tokens.border);

    // Dark macOS surfaces must not overwrite a manually selected light theme.
    const defaultLight = resolveTheme({
      presetId: "default",
      polarity: "light",
      useSystemColors: false,
    });
    const mismatchedPolarity = resolveTheme({
      presetId: "system",
      polarity: "light",
      useSystemColors: true,
      systemSnapshot: macDarkSnapshot,
    });
    expect(mismatchedPolarity.windowBackgroundHex).toBe(defaultLight.windowBackgroundHex);
    expect(mismatchedPolarity.tokens.background).toBe(defaultLight.tokens.background);
    expect(mismatchedPolarity.tokens.border).toBe(defaultLight.tokens.border);
  });

  it("parses and serializes custom color overrides safely", () => {
    expect(parseCustomThemeColors("")).toEqual({});
    expect(parseCustomThemeColors("not-json")).toEqual({});
    expect(parseCustomThemeColors(JSON.stringify({ primary: "#abc123", background: "bad" }))).toEqual({
      primary: "#ABC123",
    });
    expect(serializeCustomThemeColors({})).toBe("");
    expect(serializeCustomThemeColors({ primary: "#aabbcc", sidebar: "#112233" })).toBe(
      JSON.stringify({ primary: "#AABBCC", sidebar: "#112233" }),
    );
  });

  it("clears inline CSS variables when forcedColorsBypass is active", () => {
    const fakeProps = new Map<string, string>();
    const fakeRoot = {
      dataset: {} as Record<string, string>,
      style: {
        setProperty: (name: string, value: string) => {
          fakeProps.set(name, value);
        },
        removeProperty: (name: string) => {
          fakeProps.delete(name);
        },
      },
    } as unknown as HTMLElement;

    const normal = resolveTheme({ presetId: "glacier", polarity: "dark", useSystemColors: false });
    applyResolvedThemeToDocument(normal, fakeRoot);
    expect(fakeRoot.dataset.theme).toBe("dark");
    expect(fakeRoot.dataset.themePreset).toBe("glacier");
    expect(fakeProps.get("--app-color-primary")).toBe(normal.tokens.primary);
    expect(fakeProps.get("--app-emoji-picker-rgb-background")).toBe(
      oklchStringToRgbTriplet(normal.tokens.popover, ""),
    );
    expect(fakeProps.get("--app-emoji-picker-rgb-color")).toBe(
      oklchStringToRgbTriplet(normal.tokens["popover-foreground"], ""),
    );
    expect(fakeProps.get("--app-emoji-picker-rgb-accent")).toBe(
      oklchStringToRgbTriplet(normal.tokens.primary, ""),
    );
    expect(fakeProps.get("--app-emoji-picker-rgb-input")).toBe(
      oklchStringToRgbTriplet(normal.tokens.background, ""),
    );

    const bypassed = resolveTheme({
      presetId: "glacier",
      polarity: "dark",
      useSystemColors: false,
      systemSnapshot: {
        platform: "win32",
        shouldUseDarkColors: true,
        inForcedColorsMode: true,
        shouldUseHighContrastColors: true,
        prefersReducedTransparency: false,
        accentColor: "#0078d7",
        surfaces: null,
        supportsSystemColors: true,
        externalTheme: null,
        transparentMaterial: UNSUPPORTED_MATERIAL,
      },
    });
    applyResolvedThemeToDocument(bypassed, fakeRoot);
    expect(fakeProps.has("--app-color-primary")).toBe(false);
    expect(fakeProps.has("--app-color-background")).toBe(false);
    expect(fakeProps.has("--app-scrollbar-color")).toBe(false);
    expect(fakeProps.has("--app-emoji-picker-rgb-background")).toBe(false);
    expect(fakeProps.has("--app-emoji-picker-rgb-color")).toBe(false);
    expect(fakeProps.has("--app-emoji-picker-rgb-accent")).toBe(false);
    expect(fakeProps.has("--app-emoji-picker-rgb-input")).toBe(false);
  });

  it("derives valid emoji picker RGB triplets from active popover, foreground, primary, and background tokens", () => {
    const fakeProps = new Map<string, string>();
    const fakeRoot = {
      dataset: {} as Record<string, string>,
      style: {
        setProperty: (name: string, value: string) => {
          fakeProps.set(name, value);
        },
        removeProperty: (name: string) => {
          fakeProps.delete(name);
        },
      },
    } as unknown as HTMLElement;

    const tripletRe = /^\d{1,3}, \d{1,3}, \d{1,3}$/;

    const oledDark = resolveTheme({ presetId: "oled", polarity: "dark", useSystemColors: false });
    applyResolvedThemeToDocument(oledDark, fakeRoot);
    expect(fakeProps.get("--app-emoji-picker-rgb-background")).toMatch(tripletRe);
    expect(fakeProps.get("--app-emoji-picker-rgb-background")).toBe(
      oklchStringToRgbTriplet(oledDark.tokens.popover, ""),
    );
    expect(fakeProps.get("--app-emoji-picker-rgb-background")).not.toBe(
      oklchStringToRgbTriplet(oledDark.tokens.card, ""),
    );
    expect(fakeProps.get("--app-emoji-picker-rgb-input")).toBe("0, 0, 0");

    const customTheme = resolveTheme({
      presetId: "default",
      polarity: "light",
      useSystemColors: false,
      customColors: { background: "#F5F0EB", primary: "#16A34A" },
    });
    applyResolvedThemeToDocument(customTheme, fakeRoot);
    expect(fakeProps.get("--app-emoji-picker-rgb-background")).toBe(
      oklchStringToRgbTriplet(customTheme.tokens.popover, ""),
    );
    expect(fakeProps.get("--app-emoji-picker-rgb-color")).toBe(
      oklchStringToRgbTriplet(customTheme.tokens["popover-foreground"], ""),
    );
    expect(fakeProps.get("--app-emoji-picker-rgb-accent")).toBe(
      oklchStringToRgbTriplet(customTheme.tokens.primary, ""),
    );
    expect(fakeProps.get("--app-emoji-picker-rgb-input")).toBe(
      oklchStringToRgbTriplet(customTheme.tokens.background, ""),
    );
  });

  it("ensures every curated preset passes >= 4.5:1 WCAG AA contrast across base, rest, and hover primary button states", () => {
    for (const preset of THEME_PRESETS) {
      for (const polarity of ["dark", "light"] as const) {
        const resolved = resolveTheme({
          presetId: preset.id,
          polarity,
          useSystemColors: false,
        });
        const primary = parseOklch(resolved.tokens.primary);
        const fg = parseOklch(resolved.tokens["primary-foreground"]);
        expect(primary).not.toBeNull();
        expect(fg).not.toBeNull();

        const base = contrastBetweenOklch(primary!, fg!);
        const rest = contrastBetweenOklch(
          clampOklchToSrgbGamut({ ...primary!, l: primary!.l * 0.85 }),
          fg!,
        );
        const hover = contrastBetweenOklch(
          clampOklchToSrgbGamut({ ...primary!, l: primary!.l * 0.78 }),
          fg!,
        );
        expect(base, `${preset.id}/${polarity} base`).toBeGreaterThanOrEqual(4.5);
        expect(rest, `${preset.id}/${polarity} rest`).toBeGreaterThanOrEqual(4.5);
        expect(hover, `${preset.id}/${polarity} hover`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("propagates --app-scrollbar-color and notifies polarity listeners even when DOM started in opposite polarity", () => {
    const fakeProps = new Map<string, string>();
    const fakeRoot = {
      dataset: { theme: "light" } as Record<string, string>,
      style: {
        setProperty: (name: string, value: string) => {
          fakeProps.set(name, value);
        },
        removeProperty: (name: string) => {
          fakeProps.delete(name);
        },
      },
    } as unknown as HTMLElement;

    const listener = vi.fn();
    const unsubscribe = subscribeResolvedThemePolarity(listener);
    try {
      const darkResolved = resolveTheme({
        presetId: "default",
        polarity: "dark",
        useSystemColors: false,
      });
      applyResolvedThemeToDocument(darkResolved, fakeRoot);
      expect(fakeProps.get("--app-scrollbar-color")).toBe(darkResolved.scrollbarColor);
      expect(listener).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribe();
    }
  });

  it("layers external theme.json across preset -> system -> external -> custom -> forced-colors", () => {
    const baseSnapshot: SystemThemeSnapshot = {
      platform: "linux",
      shouldUseDarkColors: true,
      inForcedColorsMode: false,
      shouldUseHighContrastColors: false,
      prefersReducedTransparency: false,
      accentColor: "#ff5500",
      surfaces: null,
      supportsSystemColors: true,
      externalTheme: {
        status: "valid",
        filePath: "/home/alice/.config/tungstn/theme.json",
        theme: {
          version: 1,
          name: "Catppuccin",
          colors: {
            border: "#313244",
          },
          dark: {
            primary: "#89b4fa",
            background: "#1e1e2e",
            card: "#313244",
            sidebar: "#181825",
            border: "#45475a",
            destructive: "#f38ba8",
            success: "#a6e3a1",
            warning: "#f9e2af",
          },
          light: {
            primary: "#1e66f5",
            background: "#eff1f5",
            card: "#ffffff",
            sidebar: "#e6e9ef",
            border: "#ccd0da",
          },
        },
      },
      transparentMaterial: UNSUPPORTED_MATERIAL,
    };

    // Disabled external theme file leaves OS accent + preset untouched.
    const withoutExternal = resolveTheme({
      presetId: "default",
      polarity: "dark",
      useSystemColors: true,
      useExternalThemeFile: false,
      systemSnapshot: baseSnapshot,
    });
    expect(withoutExternal.windowBackgroundHex).toBe("#09090b");

    // Enabled external theme file overrides preset + OS system accent.
    const withExternalDark = resolveTheme({
      presetId: "default",
      polarity: "dark",
      useSystemColors: true,
      useExternalThemeFile: true,
      systemSnapshot: baseSnapshot,
    });
    expect(withExternalDark.windowBackgroundHex).toBe("#1e1e2e");
    expect(withExternalDark.tokens.primary).not.toBe(withoutExternal.tokens.primary);
    expect(withExternalDark.tokens.border).toBe(withExternalDark.tokens.input);

    // Dual-mode light block applies when polarity is light.
    const withExternalLight = resolveTheme({
      presetId: "default",
      polarity: "light",
      useSystemColors: true,
      useExternalThemeFile: true,
      systemSnapshot: baseSnapshot,
    });
    expect(withExternalLight.windowBackgroundHex).toBe("#eff1f5");
    expect(withExternalLight.tokens.background).not.toBe(withExternalDark.tokens.background);

    // In-app custom color overrides still win on top of external theme.json.
    const withCustomOnTop = resolveTheme({
      presetId: "default",
      polarity: "dark",
      useSystemColors: true,
      useExternalThemeFile: true,
      customColors: { background: "#101820", primary: "#22c55e" },
      systemSnapshot: baseSnapshot,
    });
    expect(withCustomOnTop.windowBackgroundHex).toBe("#101820");
    expect(withCustomOnTop.tokens.primary).not.toBe(withExternalDark.tokens.primary);

    // Forced colors mode always bypasses all overrides.
    const forced = resolveTheme({
      presetId: "default",
      polarity: "dark",
      useSystemColors: true,
      useExternalThemeFile: true,
      customColors: { background: "#101820" },
      systemSnapshot: { ...baseSnapshot, inForcedColorsMode: true },
    });
    expect(forced.forcedColorsBypass).toBe(true);
  });

  it("resolves polarity precedence cleanly between manual mode, external theme polarity, and OS portal", () => {
    const validLightExternal: SystemThemeSnapshot = {
      platform: "linux",
      shouldUseDarkColors: true,
      inForcedColorsMode: false,
      shouldUseHighContrastColors: false,
      prefersReducedTransparency: false,
      accentColor: null,
      surfaces: null,
      supportsSystemColors: false,
      externalTheme: {
        status: "valid",
        filePath: "/home/alice/.config/tungstn/theme.json",
        theme: {
          version: 1,
          polarity: "light",
          colors: { primary: "#1e66f5" },
        },
      },
      transparentMaterial: UNSUPPORTED_MATERIAL,
    };

    // followSystemTheme=false: explicit ui.theme always wins.
    expect(
      resolveEffectiveThemePolarity({
        theme: "dark",
        followSystemTheme: false,
        useExternalThemeFile: true,
        systemSnapshot: validLightExternal,
      }),
    ).toEqual({
      polarity: "dark",
      themeSource: "dark",
      drivenByExternalFile: false,
    });

    // followSystemTheme=true + useExternalThemeFile=true + valid polarity: external polarity drives both UI and window themeSource.
    expect(
      resolveEffectiveThemePolarity({
        theme: "dark",
        followSystemTheme: true,
        useExternalThemeFile: true,
        systemSnapshot: validLightExternal,
      }),
    ).toEqual({
      polarity: "light",
      themeSource: "light",
      drivenByExternalFile: true,
    });

    // followSystemTheme=true + useExternalThemeFile=false: falls back to OS shouldUseDarkColors and themeSource="system".
    expect(
      resolveEffectiveThemePolarity({
        theme: "light",
        followSystemTheme: true,
        useExternalThemeFile: false,
        systemSnapshot: validLightExternal,
      }),
    ).toEqual({
      polarity: "dark",
      themeSource: "system",
      drivenByExternalFile: false,
    });

    // Missing/invalid external theme file or omitted polarity falls back to OS.
    expect(
      resolveEffectiveThemePolarity({
        theme: "light",
        followSystemTheme: true,
        useExternalThemeFile: true,
        systemSnapshot: {
          ...validLightExternal,
          externalTheme: { status: "missing", filePath: "/home/alice/.config/tungstn/theme.json" },
        },
      }),
    ).toEqual({
      polarity: "dark",
      themeSource: "system",
      drivenByExternalFile: false,
    });

    // Non-Linux platforms never apply external theme.json polarity or colors.
    for (const platform of ["win32", "darwin"] as const) {
      const nonLinuxSnapshot: SystemThemeSnapshot = {
        ...validLightExternal,
        platform,
      };
      expect(
        resolveEffectiveThemePolarity({
          theme: "light",
          followSystemTheme: true,
          useExternalThemeFile: true,
          systemSnapshot: nonLinuxSnapshot,
        }),
      ).toEqual({
        polarity: "dark",
        themeSource: "system",
        drivenByExternalFile: false,
      });

      const resolvedWithout = resolveTheme({
        presetId: "default",
        polarity: "dark",
        useSystemColors: false,
        useExternalThemeFile: false,
        systemSnapshot: nonLinuxSnapshot,
      });
      const resolvedWith = resolveTheme({
        presetId: "default",
        polarity: "dark",
        useSystemColors: false,
        useExternalThemeFile: true,
        systemSnapshot: nonLinuxSnapshot,
      });
      expect(resolvedWith).toEqual(resolvedWithout);
    }
  });

  it("maintains >= 4.5:1 WCAG AA contrast for mid-gray external surfaces and extreme accents", () => {
    const midGraySurfaces = [
      "#747474",
      "#757575",
      "#767676",
      "#777777",
      "#808080",
      "#888888",
      "#007493",
      "#00672c",
    ];
    const extremeAccents = ["#ffff00", "#000000", "#ffffff", "#00ff00", "#ff00ff", "#6a839d"];

    for (const polarity of ["dark", "light"] as const) {
      for (const surfaceHex of midGraySurfaces) {
        const snapshot: SystemThemeSnapshot = {
          platform: "linux",
          shouldUseDarkColors: polarity === "dark",
          inForcedColorsMode: false,
          shouldUseHighContrastColors: false,
          prefersReducedTransparency: false,
          accentColor: null,
          surfaces: null,
          supportsSystemColors: false,
          externalTheme: {
            status: "valid",
            filePath: "/tmp/theme.json",
            theme: {
              version: 1,
              colors: {
                primary: extremeAccents[0],
                background: surfaceHex,
                card: surfaceHex,
                sidebar: surfaceHex,
                destructive: "#ff3366",
                success: "#22cc66",
                warning: "#ffdd33",
              },
            },
          },
          transparentMaterial: UNSUPPORTED_MATERIAL,
        };

        const resolved = resolveTheme({
          presetId: "default",
          polarity,
          useSystemColors: false,
          useExternalThemeFile: true,
          systemSnapshot: snapshot,
        });

        const bg = parseOklch(resolved.tokens.background)!;
        const fg = parseOklch(resolved.tokens.foreground)!;
        const mutedFg = parseOklch(resolved.tokens["muted-foreground"])!;
        const card = parseOklch(resolved.tokens.card)!;
        const cardFg = parseOklch(resolved.tokens["card-foreground"])!;
        const secondary = parseOklch(resolved.tokens.secondary)!;
        const secondaryFg = parseOklch(resolved.tokens["secondary-foreground"])!;
        const sidebar = parseOklch(resolved.tokens.sidebar)!;
        const sidebarFg = parseOklch(resolved.tokens["sidebar-foreground"])!;
        const accent = parseOklch(resolved.tokens.accent)!;
        const accentFg = parseOklch(resolved.tokens["accent-foreground"])!;

        expect(contrastBetweenOklch(bg, fg), `${surfaceHex}/${polarity} fg`).toBeGreaterThanOrEqual(4.5);
        expect(contrastBetweenOklch(bg, mutedFg), `${surfaceHex}/${polarity} mutedFg`).toBeGreaterThanOrEqual(4.5);
        expect(contrastBetweenOklch(card, cardFg), `${surfaceHex}/${polarity} cardFg`).toBeGreaterThanOrEqual(4.5);
        expect(contrastBetweenOklch(secondary, secondaryFg), `${surfaceHex}/${polarity} secondaryFg`).toBeGreaterThanOrEqual(4.5);
        expect(contrastBetweenOklch(sidebar, sidebarFg), `${surfaceHex}/${polarity} sidebarFg`).toBeGreaterThanOrEqual(4.5);
        expect(contrastBetweenOklch(accent, accentFg), `${surfaceHex}/${polarity} accentFg`).toBeGreaterThanOrEqual(4.5);

        // Also check derived fallback card/secondary when only background is provided.
        const bgOnly = resolveTheme({
          presetId: "default",
          polarity,
          useSystemColors: false,
          useExternalThemeFile: true,
          systemSnapshot: {
            ...snapshot,
            externalTheme: {
              status: "valid",
              filePath: "/tmp/theme.json",
              theme: { version: 1, colors: { background: surfaceHex } },
            },
          },
        });
        expect(
          contrastBetweenOklch(
            parseOklch(bgOnly.tokens.card)!,
            parseOklch(bgOnly.tokens["card-foreground"])!,
          ),
          `${surfaceHex}/${polarity} fallback cardFg`,
        ).toBeGreaterThanOrEqual(4.5);
        expect(
          contrastBetweenOklch(
            parseOklch(bgOnly.tokens.secondary)!,
            parseOklch(bgOnly.tokens["secondary-foreground"])!,
          ),
          `${surfaceHex}/${polarity} fallback secondaryFg`,
        ).toBeGreaterThanOrEqual(4.5);

        for (const semantic of ["destructive", "success", "warning"] as const) {
          const semBg = parseOklch(resolved.tokens[semantic])!;
          const semFg = parseOklch(resolved.tokens[`${semantic}-foreground`])!;
          expect(contrastBetweenOklch(semBg, semFg), `${semantic}/${polarity}`).toBeGreaterThanOrEqual(4.5);
        }
      }

      for (const accentHex of extremeAccents) {
        const snapshot: SystemThemeSnapshot = {
          platform: "linux",
          shouldUseDarkColors: polarity === "dark",
          inForcedColorsMode: false,
          shouldUseHighContrastColors: false,
          prefersReducedTransparency: false,
          accentColor: null,
          surfaces: null,
          supportsSystemColors: false,
          externalTheme: {
            status: "valid",
            filePath: "/tmp/theme.json",
            theme: {
              version: 1,
              colors: { primary: accentHex },
            },
          },
          transparentMaterial: UNSUPPORTED_MATERIAL,
        };

        const resolved = resolveTheme({
          presetId: "default",
          polarity,
          useSystemColors: false,
          useExternalThemeFile: true,
          systemSnapshot: snapshot,
        });
        const primary = parseOklch(resolved.tokens.primary)!;
        const primaryFg = parseOklch(resolved.tokens["primary-foreground"])!;
        expect(contrastBetweenOklch(primary, primaryFg)).toBeGreaterThanOrEqual(4.5);
        expect(
          contrastBetweenOklch(clampOklchToSrgbGamut({ ...primary, l: primary.l * 0.85 }), primaryFg),
        ).toBeGreaterThanOrEqual(4.5);
        expect(
          contrastBetweenOklch(clampOklchToSrgbGamut({ ...primary, l: primary.l * 0.78 }), primaryFg),
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("gates transparent material document attributes on capability, Linux window backing, forced-colors, and reduced-transparency", () => {
    expect(isMachinePreferenceKey(preferenceKeys.transparentMaterial)).toBe(true);

    const fakeProps = new Map<string, string>();
    const fakeRoot = {
      dataset: {} as Record<string, string>,
      style: {
        setProperty: (name: string, value: string) => {
          fakeProps.set(name, value);
        },
        removeProperty: (name: string) => {
          fakeProps.delete(name);
        },
      },
    } as unknown as HTMLElement;

    const baseSnapshot: SystemThemeSnapshot = {
      platform: "linux",
      shouldUseDarkColors: true,
      inForcedColorsMode: false,
      shouldUseHighContrastColors: false,
      prefersReducedTransparency: false,
      accentColor: null,
      surfaces: null,
      supportsSystemColors: false,
      externalTheme: null,
      transparentMaterial: {
        supported: true,
        experimental: true,
        backend: "linux-wayland-alpha",
        requiresRestart: true,
        windowTransparent: false,
      },
    };

    // Linux Wayland before restart: windowTransparent is false, so DOM stays opaque.
    expect(
      resolveTransparentMaterialDocumentState({
        enabled: true,
        systemSnapshot: baseSnapshot,
      }),
    ).toEqual({ active: false });

    // Linux Wayland after restart: windowTransparent is true, so DOM activates.
    const waylandActive = resolveTransparentMaterialDocumentState({
      enabled: true,
      systemSnapshot: {
        ...baseSnapshot,
        transparentMaterial: { ...baseSnapshot.transparentMaterial, windowTransparent: true },
      },
    });
    expect(waylandActive).toEqual({ active: true, backend: "linux-wayland-alpha" });

    // Reduced transparency suppresses activation without mutating preference.
    expect(
      resolveTransparentMaterialDocumentState({
        enabled: true,
        systemSnapshot: {
          ...baseSnapshot,
          prefersReducedTransparency: true,
          transparentMaterial: { ...baseSnapshot.transparentMaterial, windowTransparent: true },
        },
      }),
    ).toEqual({ active: false });

    // macOS vibrancy activates live without restart.
    const macState = resolveTransparentMaterialDocumentState({
      enabled: true,
      systemSnapshot: {
        ...baseSnapshot,
        platform: "darwin",
        transparentMaterial: {
          supported: true,
          experimental: false,
          backend: "macos-vibrancy",
          requiresRestart: false,
          windowTransparent: false,
        },
      },
    });
    expect(macState).toEqual({ active: true, backend: "macos-vibrancy" });

    const normal = resolveTheme({ presetId: "default", polarity: "dark", useSystemColors: false });
    applyResolvedThemeToDocument(normal, fakeRoot, macState);
    expect(fakeRoot.dataset.transparentMaterial).toBe("true");
    expect(fakeRoot.dataset.transparentMaterialBackend).toBe("macos-vibrancy");

    // Switching inactive removes both data-* attributes.
    applyResolvedThemeToDocument(normal, fakeRoot, { active: false });
    expect(fakeRoot.dataset.transparentMaterial).toBeUndefined();
    expect(fakeRoot.dataset.transparentMaterialBackend).toBeUndefined();

    // forcedColorsBypass forces attributes off even if active=true is passed directly.
    const forced = resolveTheme({
      presetId: "default",
      polarity: "dark",
      useSystemColors: false,
      systemSnapshot: { ...baseSnapshot, inForcedColorsMode: true },
    });
    applyResolvedThemeToDocument(forced, fakeRoot, macState);
    expect(fakeRoot.dataset.transparentMaterial).toBeUndefined();
    expect(fakeRoot.dataset.transparentMaterialBackend).toBeUndefined();
  });
});
