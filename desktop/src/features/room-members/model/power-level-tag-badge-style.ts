import type { CSSProperties } from "react";

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
// Subtle perceptual 1-tint darker OKLCH step; slight chroma easing keeps bright/pastel roles from oversaturating.
const ROLE_BADGE_LIGHTNESS_STEP = 0.06;
const ROLE_BADGE_CHROMA_FACTOR = 0.92;
const LIGHT_FOREGROUND = "#FFFFFF";
const DARK_FOREGROUND = "#111111";

interface RgbColor {
  r: number;
  g: number;
  b: number;
}

interface OklchColor {
  l: number;
  c: number;
  h: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function parseHexRgb(hex: string): RgbColor | null {
  const trimmed = hex.trim();
  if (!HEX_COLOR_RE.test(trimmed)) return null;
  return {
    r: Number.parseInt(trimmed.slice(1, 3), 16) / 255,
    g: Number.parseInt(trimmed.slice(3, 5), 16) / 255,
    b: Number.parseInt(trimmed.slice(5, 7), 16) / 255,
  };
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

function rgbToHex(rgb: RgbColor): string {
  const toByte = (channel: number) =>
    Math.round(clamp(channel, 0, 1) * 255)
      .toString(16)
      .padStart(2, "0")
      .toUpperCase();
  return `#${toByte(rgb.r)}${toByte(rgb.g)}${toByte(rgb.b)}`;
}

function srgbToOklch(rgb: RgbColor): OklchColor {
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

function oklchToSrgbGamutClamped(color: OklchColor): RgbColor {
  const l = clamp(color.l, 0, 1);
  let c = Math.max(0, color.c);
  if (l <= 0) return { r: 0, g: 0, b: 0 };
  if (l >= 1) return { r: 1, g: 1, b: 1 };

  let linear = oklchToLinearRgbRaw({ l, c, h: color.h });
  if (!isInSrgbGamut(linear)) {
    let low = 0;
    let high = c;
    for (let step = 0; step < 18; step++) {
      const mid = (low + high) / 2;
      const candidate = oklchToLinearRgbRaw({ l, c: mid, h: color.h });
      if (isInSrgbGamut(candidate)) {
        low = mid;
        linear = candidate;
      } else {
        high = mid;
      }
    }
    c = low;
    linear = oklchToLinearRgbRaw({ l, c, h: color.h });
  }

  return {
    r: linearToSrgb(linear.r),
    g: linearToSrgb(linear.g),
    b: linearToSrgb(linear.b),
  };
}

function relativeLuminance(rgb: RgbColor): number {
  const r = srgbToLinear(rgb.r);
  const g = srgbToLinear(rgb.g);
  const b = srgbToLinear(rgb.b);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(lumA: number, lumB: number): number {
  const lighter = Math.max(lumA, lumB);
  const darker = Math.min(lumA, lumB);
  return (lighter + 0.05) / (darker + 0.05);
}

const LIGHT_FG_LUMINANCE = relativeLuminance(parseHexRgb(LIGHT_FOREGROUND)!);
const DARK_FG_LUMINANCE = relativeLuminance(parseHexRgb(DARK_FOREGROUND)!);

/**
 * Returns a 1-tint darker OKLCH shade of a valid `#RRGGBB` role color.
 */
export function darkenRoleBadgeColor(color: string | null | undefined): string | null {
  if (!color) return null;
  const rgb = parseHexRgb(color);
  if (!rgb) return null;

  const oklch = srgbToOklch(rgb);
  const darkenedRgb = oklchToSrgbGamutClamped({
    l: clamp(oklch.l - ROLE_BADGE_LIGHTNESS_STEP, 0, 1),
    c: oklch.c * ROLE_BADGE_CHROMA_FACTOR,
    h: oklch.h,
  });
  return rgbToHex(darkenedRgb);
}

/**
 * Computes inline pill styles for a room role badge using a 1-tint darker
 * shade of the selected role color and an accessible contrasting foreground.
 */
export function powerLevelTagBadgeStyle(
  color: string | null | undefined,
): CSSProperties | undefined {
  const backgroundColor = darkenRoleBadgeColor(color);
  if (!backgroundColor) return undefined;

  const backgroundRgb = parseHexRgb(backgroundColor)!;
  const bgLuminance = relativeLuminance(backgroundRgb);
  const lightContrast = contrastRatio(bgLuminance, LIGHT_FG_LUMINANCE);
  const darkContrast = contrastRatio(bgLuminance, DARK_FG_LUMINANCE);

  return {
    backgroundColor,
    color: lightContrast >= darkContrast ? LIGHT_FOREGROUND : DARK_FOREGROUND,
  };
}
