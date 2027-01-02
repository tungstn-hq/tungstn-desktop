import type {
  ExternalThemeColorMap,
  ExternalThemeFilePayload,
  SystemThemeSnapshot,
  SystemThemeSurfaces,
} from "@/core/platform/system-theme";
import {
  getThemePreset,
  isValidHexColor,
  type ThemeColorTokens,
  type ThemeCustomColors,
  type ThemePolarity,
  type ThemePresetId,
} from "./presets";

export interface OklchColor {
  l: number;
  c: number;
  h: number;
}

export interface RgbColor {
  r: number;
  g: number;
  b: number;
}

export interface ResolveThemeInput {
  presetId: ThemePresetId | (string & {});
  polarity: ThemePolarity;
  useSystemColors: boolean;
  useExternalThemeFile?: boolean;
  customColors?: ThemeCustomColors;
  systemSnapshot?: SystemThemeSnapshot | null;
}

export interface ResolveThemePolarityInput {
  theme: string;
  followSystemTheme: boolean;
  useExternalThemeFile?: boolean;
  systemSnapshot?: SystemThemeSnapshot | null;
}

export interface ResolvedThemePolarity {
  polarity: ThemePolarity;
  themeSource: "system" | "light" | "dark";
  drivenByExternalFile: boolean;
}

export interface ResolvedTheme {
  presetId: ThemePresetId;
  polarity: ThemePolarity;
  tokens: ThemeColorTokens;
  scrollbarColor: string;
  windowBackgroundHex: string;
  forcedColorsBypass: boolean;
}

const LIGHT_FG_OKLCH: OklchColor = { l: 0.99, c: 0, h: 0 };
const DARK_FG_OKLCH: OklchColor = { l: 0.12, c: 0, h: 0 };
const DARK_SURFACE_INK_OKLCH: OklchColor = { l: 0.1, c: 0, h: 0 };
const PURE_WHITE_OKLCH: OklchColor = { l: 1, c: 0, h: 0 };
const PURE_BLACK_OKLCH: OklchColor = { l: 0, c: 0, h: 0 };
const MIN_PRIMARY_CONTRAST = 4.5;
const MAX_ACCENT_CHROMA = 0.22;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function roundTo(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export function hexToRgb(hex: string): RgbColor | null {
  if (!isValidHexColor(hex)) return null;
  const clean = hex.trim().slice(1);
  return {
    r: Number.parseInt(clean.slice(0, 2), 16) / 255,
    g: Number.parseInt(clean.slice(2, 4), 16) / 255,
    b: Number.parseInt(clean.slice(4, 6), 16) / 255,
  };
}

export function rgbToHex(rgb: RgbColor): string {
  const toByte = (channel: number) =>
    Math.round(clamp(channel, 0, 1) * 255)
      .toString(16)
      .padStart(2, "0");
  return `#${toByte(rgb.r)}${toByte(rgb.g)}${toByte(rgb.b)}`;
}

export function rgbToCssTriplet(rgb: RgbColor): string {
  const toByte = (channel: number) => Math.round(clamp(channel, 0, 1) * 255);
  return `${toByte(rgb.r)}, ${toByte(rgb.g)}, ${toByte(rgb.b)}`;
}

function srgbToLinear(channel: number): number {
  return channel <= 0.04045
    ? channel / 12.92
    : ((channel + 0.055) / 1.055) ** 2.4;
}

function linearToSrgb(channel: number): number {
  const clamped = clamp(channel, 0, 1);
  return clamped <= 0.0031308
    ? 12.92 * clamped
    : 1.055 * clamped ** (1 / 2.4) - 0.055;
}

export function srgbToOklch(rgb: RgbColor): OklchColor {
  const r = srgbToLinear(rgb.r);
  const g = srgbToLinear(rgb.g);
  const b = srgbToLinear(rgb.b);

  const l = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b;
  const m = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b;
  const s = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b;

  const lRoot = Math.cbrt(l);
  const mRoot = Math.cbrt(m);
  const sRoot = Math.cbrt(s);

  const L = 0.2104542553 * lRoot + 0.793617785 * mRoot - 0.0040720468 * sRoot;
  const a = 1.9779984951 * lRoot - 2.428592205 * mRoot + 0.4505937099 * sRoot;
  const bLab = 0.0259040371 * lRoot + 0.7827717662 * mRoot - 0.808675766 * sRoot;

  const C = Math.hypot(a, bLab);
  const H = C < 1e-6 ? 0 : ((Math.atan2(bLab, a) * 180) / Math.PI + 360) % 360;
  return { l: clamp(L, 0, 1), c: Math.max(0, C), h: H };
}

function oklchToLinearRgbRaw(color: OklchColor): RgbColor {
  const rad = (color.h * Math.PI) / 180;
  const a = color.c * Math.cos(rad);
  const b = color.c * Math.sin(rad);

  const lRoot = color.l + 0.3963377774 * a + 0.2158037573 * b;
  const mRoot = color.l - 0.1055613458 * a - 0.0638541728 * b;
  const sRoot = color.l - 0.0894841775 * a - 1.291485548 * b;

  const l = lRoot * lRoot * lRoot;
  const m = mRoot * mRoot * mRoot;
  const s = sRoot * sRoot * sRoot;

  return {
    r: 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    g: -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    b: -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  };
}

function isInSrgbGamut(rgb: RgbColor): boolean {
  const eps = 1e-4;
  return (
    rgb.r >= -eps && rgb.r <= 1 + eps
    && rgb.g >= -eps && rgb.g <= 1 + eps
    && rgb.b >= -eps && rgb.b <= 1 + eps
  );
}

export function clampOklchToSrgbGamut(color: OklchColor): OklchColor {
  const l = clamp(color.l, 0, 1);
  if (color.c <= 1e-6 || l <= 0 || l >= 1) {
    return { l, c: 0, h: color.h };
  }
  const initial = { l, c: color.c, h: color.h };
  if (isInSrgbGamut(oklchToLinearRgbRaw(initial))) {
    return initial;
  }
  let low = 0;
  let high = color.c;
  for (let i = 0; i < 16; i += 1) {
    const mid = (low + high) / 2;
    if (isInSrgbGamut(oklchToLinearRgbRaw({ l, c: mid, h: color.h }))) {
      low = mid;
    } else {
      high = mid;
    }
  }
  return { l, c: low, h: color.h };
}

export function oklchToRgb(color: OklchColor): RgbColor {
  const gamutMapped = clampOklchToSrgbGamut(color);
  const linear = oklchToLinearRgbRaw(gamutMapped);
  return {
    r: linearToSrgb(linear.r),
    g: linearToSrgb(linear.g),
    b: linearToSrgb(linear.b),
  };
}

export function oklchToHex(color: OklchColor): string {
  return rgbToHex(oklchToRgb(color));
}

const OKLCH_RE = /^oklch\(\s*([0-9.]+)\s+([0-9.]+)\s+([0-9.]+)\s*\)$/i;

export function parseOklch(value: string): OklchColor | null {
  const match = OKLCH_RE.exec(value.trim());
  if (!match) return null;
  const l = Number(match[1]);
  const c = Number(match[2]);
  const h = Number(match[3]);
  if (!Number.isFinite(l) || !Number.isFinite(c) || !Number.isFinite(h)) return null;
  return { l: clamp(l, 0, 1), c: Math.max(0, c), h };
}

export function oklchStringToHex(value: string, fallback = "#050b16"): string {
  const parsed = parseOklch(value);
  return parsed ? oklchToHex(parsed).toUpperCase() : fallback.toUpperCase();
}

export function oklchStringToRgbTriplet(value: string, fallback: string): string {
  const parsed = parseOklch(value);
  return parsed ? rgbToCssTriplet(oklchToRgb(parsed)) : fallback;
}

export function formatOklch(color: OklchColor): string {
  const l = roundTo(clamp(color.l, 0, 1), 4);
  const c = roundTo(Math.max(0, color.c), 4);
  const h = c === 0 ? 0 : roundTo(((color.h % 360) + 360) % 360, 2);
  return `oklch(${l} ${c} ${h})`;
}

export function relativeLuminance(rgb: RgbColor): number {
  const r = srgbToLinear(clamp(rgb.r, 0, 1));
  const g = srgbToLinear(clamp(rgb.g, 0, 1));
  const b = srgbToLinear(clamp(rgb.b, 0, 1));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function wcagContrastRatio(a: RgbColor, b: RgbColor): number {
  const lumA = relativeLuminance(a);
  const lumB = relativeLuminance(b);
  const lighter = Math.max(lumA, lumB);
  const darker = Math.min(lumA, lumB);
  return (lighter + 0.05) / (darker + 0.05);
}

export function contrastBetweenOklch(a: OklchColor, b: OklchColor): number {
  return wcagContrastRatio(oklchToRgb(a), oklchToRgb(b));
}

function minPrimaryButtonContrast(primary: OklchColor, foreground: OklchColor): number {
  // Primary buttons render at full lightness (rings/links), calc(l * 0.85) at rest,
  // and calc(l * 0.78) on hover (desktop/src/components/ui/button.tsx).
  const states: OklchColor[] = [
    primary,
    clampOklchToSrgbGamut({ ...primary, l: primary.l * 0.85 }),
    clampOklchToSrgbGamut({ ...primary, l: primary.l * 0.78 }),
  ];
  return Math.min(...states.map((state) => contrastBetweenOklch(state, foreground)));
}

export interface DerivedPrimary {
  primary: OklchColor;
  foreground: OklchColor;
  minContrast: number;
}

export function deriveAccessiblePrimary(
  hex: string,
  polarity: ThemePolarity,
): DerivedPrimary | null {
  const rgb = hexToRgb(hex);
  if (!rgb) return null;
  const seed = srgbToOklch(rgb);

  const minBand = polarity === "dark" ? 0.56 : 0.42;
  const maxBand = polarity === "dark" ? 0.72 : 0.56;
  const baseL = clamp(seed.l, minBand, maxBand);
  const baseC = Math.min(seed.c, MAX_ACCENT_CHROMA);

  const evaluateAt = (l: number): DerivedPrimary => {
    const candidate = clampOklchToSrgbGamut({ l, c: baseC, h: seed.h });
    const emitted = parseOklch(formatOklch(candidate)) ?? candidate;
    const lightContrast = minPrimaryButtonContrast(emitted, LIGHT_FG_OKLCH);
    const darkContrast = minPrimaryButtonContrast(emitted, DARK_FG_OKLCH);
    if (lightContrast >= darkContrast) {
      return { primary: emitted, foreground: LIGHT_FG_OKLCH, minContrast: lightContrast };
    }
    return { primary: emitted, foreground: DARK_FG_OKLCH, minContrast: darkContrast };
  };

  let best = evaluateAt(baseL);
  if (best.minContrast >= MIN_PRIMARY_CONTRAST) {
    return best;
  }

  // Search outward from baseL within the safe band first, then slightly beyond
  // if a mid-luminance hue sits in the dead zone between light and dark text.
  const searchMin = polarity === "dark" ? 0.48 : 0.36;
  const searchMax = polarity === "dark" ? 0.78 : 0.62;
  for (let delta = 0.01; delta <= 0.3; delta += 0.01) {
    const candidates = [baseL - delta, baseL + delta].filter(
      (candidateL) => candidateL >= searchMin && candidateL <= searchMax,
    );
    for (const candidateL of candidates) {
      const evaluated = evaluateAt(candidateL);
      if (evaluated.minContrast > best.minContrast) {
        best = evaluated;
      }
      if (evaluated.minContrast >= MIN_PRIMARY_CONTRAST) {
        return evaluated;
      }
    }
  }

  return best;
}

export function deriveAccentTokensFromHex(
  accentHex: string,
  polarity: ThemePolarity,
): Partial<ThemeColorTokens> | null {
  const derived = deriveAccessiblePrimary(accentHex, polarity);
  if (!derived) return null;

  const primaryStr = formatOklch(derived.primary);
  const fgStr = formatOklch(derived.foreground);
  const accentTintChroma = derived.primary.c < 0.02
    ? 0
    : clamp(derived.primary.c * 0.16, 0.015, 0.03);
  const sidebarAccentChroma = derived.primary.c < 0.02
    ? 0
    : clamp(derived.primary.c * 0.14, 0.012, 0.026);

  const accent = clampOklchToSrgbGamut({
    l: polarity === "dark" ? 0.25 : 0.935,
    c: accentTintChroma,
    h: derived.primary.h,
  });
  const accentForeground = chooseSurfaceForegroundsForOklch(accent).foreground;
  const sidebarAccent = clampOklchToSrgbGamut({
    l: polarity === "dark" ? 0.2 : 0.925,
    c: sidebarAccentChroma,
    h: derived.primary.h,
  });

  return {
    primary: primaryStr,
    "primary-foreground": fgStr,
    ring: primaryStr,
    accent: formatOklch(accent),
    "accent-foreground": accentForeground,
    "sidebar-accent": formatOklch(sidebarAccent),
  };
}

function chooseSurfaceForegroundsForOklch(
  surface: OklchColor,
): { foreground: string; mutedForeground: string } {
  const emittedSurface = parseOklch(formatOklch(surface)) ?? surface;
  const rgb = oklchToRgb(emittedSurface);
  const lightInkContrast = wcagContrastRatio(rgb, oklchToRgb(LIGHT_FG_OKLCH));
  const darkInkContrast = wcagContrastRatio(rgb, oklchToRgb(DARK_SURFACE_INK_OKLCH));
  const preferLightText = lightInkContrast >= darkInkContrast;

  let primaryFg = preferLightText ? LIGHT_FG_OKLCH : DARK_SURFACE_INK_OKLCH;
  const primaryContrast = preferLightText ? lightInkContrast : darkInkContrast;
  if (primaryContrast < MIN_PRIMARY_CONTRAST) {
    const pureWhiteContrast = wcagContrastRatio(rgb, oklchToRgb(PURE_WHITE_OKLCH));
    const pureBlackContrast = wcagContrastRatio(rgb, oklchToRgb(PURE_BLACK_OKLCH));
    primaryFg = pureWhiteContrast >= pureBlackContrast ? PURE_WHITE_OKLCH : PURE_BLACK_OKLCH;
  }

  const targetIsLight = primaryFg.l >= 0.5;
  const startL = targetIsLight ? 0.68 : 0.45;
  const endL = targetIsLight ? Math.min(0.96, primaryFg.l) : Math.max(0.12, primaryFg.l);
  const step = targetIsLight ? 0.02 : -0.02;

  // Search mutedForeground lightness toward the winning pole until >= 4.5:1 is met
  // on the exact emitted OKLCH strings.
  for (let i = 0; i <= 25; i += 1) {
    const candidateL = startL + step * i;
    const outOfRange = targetIsLight ? candidateL > endL + 1e-6 : candidateL < endL - 1e-6;
    if (outOfRange) break;
    const clampedL = clamp(candidateL, 0, 1);
    const candidate = clampOklchToSrgbGamut({ l: clampedL, c: 0.012, h: emittedSurface.h });
    const formattedCandidate = formatOklch(candidate);
    const emittedCandidate = parseOklch(formattedCandidate) ?? candidate;
    if (wcagContrastRatio(rgb, oklchToRgb(emittedCandidate)) >= MIN_PRIMARY_CONTRAST) {
      return {
        foreground: formatOklch(primaryFg),
        mutedForeground: formattedCandidate,
      };
    }
  }

  return {
    foreground: formatOklch(primaryFg),
    mutedForeground: formatOklch(primaryFg),
  };
}

function chooseSurfaceForegrounds(
  surfaceHex: string,
  polarity: ThemePolarity,
): { foreground: string; mutedForeground: string } {
  const rgb = hexToRgb(surfaceHex);
  if (!rgb) {
    return polarity === "dark"
      ? { foreground: "oklch(0.99 0 0)", mutedForeground: "oklch(0.65 0.015 285)" }
      : { foreground: "oklch(0.1 0 0)", mutedForeground: "oklch(0.45 0.015 285)" };
  }
  return chooseSurfaceForegroundsForOklch(srgbToOklch(rgb));
}

const HEX_8_COLOR_RE = /^#([0-9a-f]{6})([0-9a-f]{2})$/i;

function parseSurfaceRgb(value: string | undefined, backdrop: RgbColor): RgbColor | null {
  if (!value) return null;
  const trimmed = value.trim();
  const opaque = hexToRgb(trimmed);
  if (opaque) return opaque;
  const match = HEX_8_COLOR_RE.exec(trimmed);
  if (!match?.[1] || !match[2]) return null;
  const alpha = Number.parseInt(match[2], 16) / 255;
  if (alpha <= 0) return null;
  const fg = hexToRgb(`#${match[1]}`);
  if (!fg) return null;
  if (alpha >= 1) return fg;
  const invAlpha = 1 - alpha;
  return {
    r: fg.r * alpha + backdrop.r * invAlpha,
    g: fg.g * alpha + backdrop.g * invAlpha,
    b: fg.b * alpha + backdrop.b * invAlpha,
  };
}

export function deriveMacOsSurfaceOverrides(
  surfaces: SystemThemeSurfaces,
  polarity: ThemePolarity,
): { tokens: Partial<ThemeColorTokens>; windowBackgroundHex?: string } {
  const tokens: Partial<ThemeColorTokens> = {};
  let windowBackgroundHex: string | undefined;
  const fallbackBackdrop: RgbColor =
    polarity === "light"
      ? { r: 240 / 255, g: 248 / 255, b: 253 / 255 }
      : { r: 5 / 255, g: 11 / 255, b: 22 / 255 };

  const windowRgb = parseSurfaceRgb(surfaces.windowBackground, fallbackBackdrop);
  let bg: OklchColor | null = null;
  let isLightWindow = polarity === "light";
  if (windowRgb) {
    isLightWindow = relativeLuminance(windowRgb) > 0.35;
    if ((polarity === "light" && !isLightWindow) || (polarity === "dark" && isLightWindow)) {
      return { tokens };
    }
    bg = srgbToOklch(windowRgb);
    const { foreground, mutedForeground } = chooseSurfaceForegroundsForOklch(bg);
    tokens.background = formatOklch(bg);
    tokens.foreground = foreground;
    tokens["muted-foreground"] = mutedForeground;
    windowBackgroundHex = rgbToHex(windowRgb).toLowerCase();
  }

  const surfaceBackdrop = windowRgb ?? fallbackBackdrop;

  const cardRgb =
    parseSurfaceRgb(surfaces.controlBackground, surfaceBackdrop) ?? windowRgb;
  let resolvedCard: OklchColor | null = null;
  if (cardRgb) {
    let card = srgbToOklch(cardRgb);
    // macOS dark mode reports identical #1E1E1E for window-background and
    // control-background; elevate card/popover so the room-list sidebar and
    // cards remain visually distinct from the chat timeline.
    if (bg && Math.abs(card.l - bg.l) < 0.015) {
      let cardL: number;
      if (!isLightWindow) {
        cardL = Math.min(0.95, bg.l + 0.035);
      } else if (bg.l >= 0.985) {
        cardL = Math.max(0.05, bg.l - 0.025);
      } else {
        cardL = Math.min(1, bg.l + 0.015);
      }
      card = clampOklchToSrgbGamut({ l: cardL, c: bg.c, h: bg.h });
    }
    resolvedCard = card;
    const { foreground } = chooseSurfaceForegroundsForOklch(card);
    tokens.card = formatOklch(card);
    tokens["card-foreground"] = foreground;
    tokens.popover = formatOklch(card);
    tokens["popover-foreground"] = foreground;
  }

  const sidebarRgb =
    parseSurfaceRgb(surfaces.underPageBackground, surfaceBackdrop) ?? windowRgb;
  if (sidebarRgb) {
    let sidebar = srgbToOklch(sidebarRgb);
    // Keep outer shell chrome recessed below the main canvas (and distinct from
    // card): macOS under-page-background is lighter than window-background in
    // dark mode (#282828 vs #1E1E1E) and mid-gray (#969696) in light mode.
    const needsRecessedSidebar =
      bg !== null
      && (
        sidebar.l >= bg.l - 0.015
        || (isLightWindow && sidebar.l < bg.l - 0.12)
        || (resolvedCard !== null && Math.abs(sidebar.l - resolvedCard.l) < 0.015)
      );
    if (bg && needsRecessedSidebar) {
      const sidebarL = Math.max(0.05, bg.l - 0.025);
      sidebar = clampOklchToSrgbGamut({ l: sidebarL, c: bg.c, h: bg.h });
    }
    const { foreground } = chooseSurfaceForegroundsForOklch(sidebar);
    tokens.sidebar = formatOklch(sidebar);
    tokens["sidebar-foreground"] = foreground;
  }

  const sepRgb = parseSurfaceRgb(surfaces.separator, surfaceBackdrop);
  if (sepRgb) {
    const sep = srgbToOklch(sepRgb);
    tokens.border = formatOklch(sep);
    tokens.input = formatOklch(sep);
  }

  return { tokens, windowBackgroundHex };
}

function deriveCustomOverrides(
  customColors: ThemeCustomColors,
  polarity: ThemePolarity,
): { tokens: Partial<ThemeColorTokens>; windowBackgroundHex?: string } {
  const tokens: Partial<ThemeColorTokens> = {};
  let windowBackgroundHex: string | undefined;

  if (customColors.primary && isValidHexColor(customColors.primary)) {
    const accentTokens = deriveAccentTokensFromHex(customColors.primary, polarity);
    if (accentTokens) Object.assign(tokens, accentTokens);
  }

  if (customColors.background && isValidHexColor(customColors.background)) {
    const bgRgb = hexToRgb(customColors.background)!;
    const bg = srgbToOklch(bgRgb);
    const isLightSurface = relativeLuminance(bgRgb) > 0.35;
    const { foreground, mutedForeground } = chooseSurfaceForegrounds(
      customColors.background,
      isLightSurface ? "light" : "dark",
    );
    const cardL = isLightSurface ? Math.min(1, bg.l + 0.015) : Math.min(0.95, bg.l + 0.035);
    const mutedL = isLightSurface ? Math.max(0.05, bg.l - 0.03) : Math.min(0.92, bg.l + 0.075);
    const borderL = isLightSurface ? Math.max(0.1, bg.l - 0.11) : Math.min(0.88, bg.l + 0.15);

    tokens.background = formatOklch(bg);
    tokens.foreground = foreground;
    tokens.card = formatOklch(clampOklchToSrgbGamut({ l: cardL, c: bg.c, h: bg.h }));
    tokens["card-foreground"] = foreground;
    tokens.popover = tokens.card;
    tokens["popover-foreground"] = foreground;
    tokens.muted = formatOklch(clampOklchToSrgbGamut({ l: mutedL, c: bg.c * 0.9, h: bg.h }));
    tokens["muted-foreground"] = mutedForeground;
    tokens.border = formatOklch(clampOklchToSrgbGamut({ l: borderL, c: bg.c * 0.8, h: bg.h }));
    tokens.input = tokens.border;
    windowBackgroundHex = customColors.background.toLowerCase();
  }

  if (customColors.sidebar && isValidHexColor(customColors.sidebar)) {
    const sidebarRgb = hexToRgb(customColors.sidebar)!;
    const sidebar = srgbToOklch(sidebarRgb);
    const isLightSidebar = relativeLuminance(sidebarRgb) > 0.35;
    const { foreground } = chooseSurfaceForegrounds(
      customColors.sidebar,
      isLightSidebar ? "light" : "dark",
    );
    const sidebarAccentL = isLightSidebar
      ? Math.max(0.08, sidebar.l - 0.04)
      : Math.min(0.9, sidebar.l + 0.075);

    tokens.sidebar = formatOklch(sidebar);
    tokens["sidebar-foreground"] = foreground;
    if (!customColors.primary) {
      tokens["sidebar-accent"] = formatOklch(
        clampOklchToSrgbGamut({ l: sidebarAccentL, c: sidebar.c, h: sidebar.h }),
      );
    }
  }

  return { tokens, windowBackgroundHex };
}

export function resolveEffectiveThemePolarity(
  input: ResolveThemePolarityInput,
): ResolvedThemePolarity {
  const externalTheme =
    input.systemSnapshot?.platform === "linux"
      ? input.systemSnapshot.externalTheme
      : null;
  const externalPolarity =
    input.useExternalThemeFile && externalTheme?.status === "valid"
      ? externalTheme.theme.polarity
      : undefined;

  if (!input.followSystemTheme) {
    const polarity: ThemePolarity = input.theme === "light" ? "light" : "dark";
    return { polarity, themeSource: polarity, drivenByExternalFile: false };
  }

  if (externalPolarity === "dark" || externalPolarity === "light") {
    return {
      polarity: externalPolarity,
      themeSource: externalPolarity,
      drivenByExternalFile: true,
    };
  }

  const shouldUseDark = input.systemSnapshot?.shouldUseDarkColors ?? true;
  const polarity: ThemePolarity = shouldUseDark ? "dark" : "light";
  return { polarity, themeSource: "system", drivenByExternalFile: false };
}

export function getActiveExternalThemeColors(
  theme: ExternalThemeFilePayload,
  polarity: ThemePolarity,
): ExternalThemeColorMap {
  return {
    ...theme.colors,
    ...theme[polarity],
  };
}

function formatSurfaceScrollbarColor(bg: OklchColor, isLightSurface: boolean): string {
  const thumbL = isLightSurface
    ? roundTo(clamp(bg.l - 0.28, 0.45, 0.72), 3)
    : roundTo(clamp(bg.l + 0.26, 0.34, 0.56), 3);
  const thumbC = roundTo(Math.min(bg.c, isLightSurface ? 0.02 : 0.025), 3);
  const thumbH = thumbC === 0 ? 0 : roundTo(((bg.h % 360) + 360) % 360, 1);
  const alpha = isLightSurface ? 0.6 : 0.5;
  return `oklch(${thumbL} ${thumbC} ${thumbH} / ${alpha}) transparent`;
}

export function deriveExternalThemeOverrides(
  colorMap: ExternalThemeColorMap,
  polarity: ThemePolarity,
): {
  tokens: Partial<ThemeColorTokens>;
  windowBackgroundHex?: string;
  scrollbarColor?: string;
} {
  const tokens: Partial<ThemeColorTokens> = {};
  let windowBackgroundHex: string | undefined;
  let scrollbarColor: string | undefined;

  if (colorMap.background && isValidHexColor(colorMap.background)) {
    const bgRgb = hexToRgb(colorMap.background)!;
    const bg = srgbToOklch(bgRgb);
    const isLightSurface = relativeLuminance(bgRgb) > 0.35;
    const surfacePolarity: ThemePolarity = isLightSurface ? "light" : "dark";
    const { foreground, mutedForeground } = chooseSurfaceForegrounds(
      colorMap.background,
      surfacePolarity,
    );
    const cardL = isLightSurface ? Math.min(1, bg.l + 0.015) : Math.min(0.95, bg.l + 0.035);
    const mutedL = isLightSurface ? Math.max(0.05, bg.l - 0.03) : Math.min(0.92, bg.l + 0.075);
    const secondaryL = isLightSurface ? Math.max(0.05, bg.l - 0.04) : Math.min(0.92, bg.l + 0.1);
    const borderL = isLightSurface ? Math.max(0.1, bg.l - 0.11) : Math.min(0.88, bg.l + 0.15);

    const defaultCard = clampOklchToSrgbGamut({ l: cardL, c: bg.c, h: bg.h });
    const cardForeground = chooseSurfaceForegroundsForOklch(defaultCard).foreground;
    const secondary = clampOklchToSrgbGamut({ l: secondaryL, c: bg.c * 0.9, h: bg.h });
    const secondaryForeground = chooseSurfaceForegroundsForOklch(secondary).foreground;
    const muted = clampOklchToSrgbGamut({ l: mutedL, c: bg.c * 0.9, h: bg.h });
    const border = clampOklchToSrgbGamut({ l: borderL, c: bg.c * 0.8, h: bg.h });

    tokens.background = formatOklch(bg);
    tokens.foreground = foreground;
    tokens.muted = formatOklch(muted);
    tokens["muted-foreground"] = mutedForeground;
    tokens.secondary = formatOklch(secondary);
    tokens["secondary-foreground"] = secondaryForeground;
    tokens.card = formatOklch(defaultCard);
    tokens["card-foreground"] = cardForeground;
    tokens.popover = tokens.card;
    tokens["popover-foreground"] = cardForeground;
    tokens.border = formatOklch(border);
    tokens.input = tokens.border;
    windowBackgroundHex = colorMap.background.toLowerCase();
    scrollbarColor = formatSurfaceScrollbarColor(bg, isLightSurface);
  }

  if (colorMap.card && isValidHexColor(colorMap.card)) {
    const card = srgbToOklch(hexToRgb(colorMap.card)!);
    const { foreground } = chooseSurfaceForegrounds(colorMap.card, polarity);
    tokens.card = formatOklch(card);
    tokens["card-foreground"] = foreground;
    tokens.popover = tokens.card;
    tokens["popover-foreground"] = foreground;
  }

  if (colorMap.sidebar && isValidHexColor(colorMap.sidebar)) {
    const sidebarRgb = hexToRgb(colorMap.sidebar)!;
    const sidebar = srgbToOklch(sidebarRgb);
    const isLightSidebar = relativeLuminance(sidebarRgb) > 0.35;
    const { foreground } = chooseSurfaceForegrounds(
      colorMap.sidebar,
      isLightSidebar ? "light" : "dark",
    );
    const sidebarAccentL = isLightSidebar
      ? Math.max(0.08, sidebar.l - 0.04)
      : Math.min(0.9, sidebar.l + 0.075);

    tokens.sidebar = formatOklch(sidebar);
    tokens["sidebar-foreground"] = foreground;
    tokens["sidebar-accent"] = formatOklch(
      clampOklchToSrgbGamut({ l: sidebarAccentL, c: sidebar.c, h: sidebar.h }),
    );
  }

  if (colorMap.border && isValidHexColor(colorMap.border)) {
    const border = srgbToOklch(hexToRgb(colorMap.border)!);
    tokens.border = formatOklch(border);
    tokens.input = tokens.border;
  }

  if (colorMap.primary && isValidHexColor(colorMap.primary)) {
    const accentTokens = deriveAccentTokensFromHex(colorMap.primary, polarity);
    if (accentTokens) {
      Object.assign(tokens, accentTokens);
    }
  }

  const semanticAccentKeys = ["destructive", "success", "warning"] as const;
  for (const key of semanticAccentKeys) {
    const hex = colorMap[key];
    if (!hex || !isValidHexColor(hex)) continue;
    const clamped = clampOklchToSrgbGamut(srgbToOklch(hexToRgb(hex)!));
    const { foreground } = chooseSurfaceForegroundsForOklch(clamped);
    tokens[key] = formatOklch(clamped);
    tokens[`${key}-foreground`] = foreground;
  }

  return { tokens, windowBackgroundHex, scrollbarColor };
}

export function resolveTheme(input: ResolveThemeInput): ResolvedTheme {
  const preset = getThemePreset(input.presetId);
  const variant = input.polarity === "light" ? preset.light : preset.dark;
  const tokens: ThemeColorTokens = { ...variant.tokens };
  let windowBackgroundHex = variant.windowBackgroundHex;
  let scrollbarColor = variant.scrollbarColor;
  const forcedColorsBypass = Boolean(input.systemSnapshot?.inForcedColorsMode);

  if (!forcedColorsBypass) {
    // System preset applies macOS NSColor surfaces when available, plus OS accent.
    if (preset.id === "system" && input.systemSnapshot?.surfaces) {
      const surfaceOverrides = deriveMacOsSurfaceOverrides(
        input.systemSnapshot.surfaces,
        input.polarity,
      );
      Object.assign(tokens, surfaceOverrides.tokens);
      if (surfaceOverrides.windowBackgroundHex) {
        windowBackgroundHex = surfaceOverrides.windowBackgroundHex;
      }
    }

    const shouldApplySystemAccent =
      (input.useSystemColors || preset.id === "system")
      && Boolean(input.systemSnapshot?.supportsSystemColors)
      && Boolean(input.systemSnapshot?.accentColor);

    if (shouldApplySystemAccent && input.systemSnapshot?.accentColor) {
      const accentOverrides = deriveAccentTokensFromHex(
        input.systemSnapshot.accentColor,
        input.polarity,
      );
      if (accentOverrides) {
        Object.assign(tokens, accentOverrides);
      }
    }

    if (
      input.useExternalThemeFile
      && input.systemSnapshot?.platform === "linux"
      && input.systemSnapshot.externalTheme?.status === "valid"
    ) {
      const activeExternalColors = getActiveExternalThemeColors(
        input.systemSnapshot.externalTheme.theme,
        input.polarity,
      );
      const externalOverrides = deriveExternalThemeOverrides(
        activeExternalColors,
        input.polarity,
      );
      Object.assign(tokens, externalOverrides.tokens);
      if (externalOverrides.windowBackgroundHex) {
        windowBackgroundHex = externalOverrides.windowBackgroundHex;
      }
      if (externalOverrides.scrollbarColor) {
        scrollbarColor = externalOverrides.scrollbarColor;
      }
    }

    if (input.customColors) {
      const customOverrides = deriveCustomOverrides(input.customColors, input.polarity);
      Object.assign(tokens, customOverrides.tokens);
      if (customOverrides.windowBackgroundHex) {
        windowBackgroundHex = customOverrides.windowBackgroundHex;
      }
    }
  }

  return {
    presetId: preset.id,
    polarity: input.polarity,
    tokens,
    scrollbarColor,
    windowBackgroundHex,
    forcedColorsBypass,
  };
}
