import { validHex } from "./username-style";
import { usernameGradientStops } from "./username-gradient";

const MIN_CONTRAST = 4.5;
interface DisplayPalette { colors: readonly string[]; adjusted: boolean }
const palettes = new Map<string, DisplayPalette | null>();
const linearChannel = (value: number) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
const linearRgb = (hex: string) => [1, 3, 5].map((start) => linearChannel(parseInt(hex.slice(start, start + 2), 16) / 255));
const rgbLuminance = (rgb: readonly number[]) => rgb[0]! * 0.2126 + rgb[1]! * 0.7152 + rgb[2]! * 0.0722;
export const luminance = (hex: string) => rgbLuminance(linearRgb(hex));

function encode(rgb: readonly number[]) {
  return `#${rgb.map((value) => {
    const srgb = value <= 0.0031308 ? 12.92 * value : 1.055 * value ** (1 / 2.4) - 0.055;
    return Math.round(Math.min(1, Math.max(0, srgb)) * 255).toString(16).padStart(2, "0");
  }).join("").toUpperCase()}`;
}

export function readablePaint(colors: readonly string[], backgrounds: readonly string[]): boolean {
  if (!colors.length || !colors.every(validHex) || !backgrounds.length || !backgrounds.every(validHex)) return false;
  const stops = colors.map(luminance);
  return backgrounds.every((background) => {
    const bg = luminance(background);
    return stops.every((stop) => (Math.max(stop, bg) + 0.05) / (Math.min(stop, bg) + 0.05) >= MIN_CONTRAST)
      && (stops.every((stop) => stop > bg) || stops.every((stop) => stop < bg));
  });
}

/** Tint or shade only failing stops. All stops stay on one side of the background
 * so the entire srgb-linear gradient remains readable, including between stops. */
function adjust(colors: readonly string[], backgrounds: readonly string[]): readonly string[] | null {
  if (readablePaint(colors, backgrounds)) return colors;
  const backdrop = backgrounds.map(luminance);
  const candidates = [0, 1].flatMap((target) => {
    const endpoint = target === 0 ? "#000000" : "#FFFFFF";
    if (!readablePaint([endpoint], backgrounds)) return [];
    const passes = (hex: string) => {
      const value = luminance(hex);
      return backdrop.every((bg) => target === 1
        ? (value + 0.05) / (bg + 0.05) >= MIN_CONTRAST
        : (bg + 0.05) / (value + 0.05) >= MIN_CONTRAST);
    };
    const adjusted = colors.map((color) => {
      if (passes(color)) return color;
      const rgb = linearRgb(color);
      let low = 0;
      let high = 1;
      let best = endpoint;
      // Evaluate the actual quantized hex output, not a rounded contrast ratio.
      for (let step = 0; step < 16; step++) {
        const amount = (low + high) / 2;
        const candidate = encode(rgb.map((value) => value + (target - value) * amount));
        if (passes(candidate)) { high = amount; best = candidate; } else low = amount;
      }
      return best;
    });
    const cost = adjusted.reduce((sum, color, index) => sum + Math.abs(luminance(color) - luminance(colors[index]!)), 0);
    return [{ colors: adjusted, cost }];
  });
  candidates.sort((a, b) => a.cost - b.cost);
  return candidates[0]?.colors ?? null;
}

function displayPalette(colors: readonly string[], backgrounds: readonly string[], gradient?: "open" | "closed"): DisplayPalette | null {
  if (colors.length < 1 || colors.length > 4 || !colors.every(validHex) || !backgrounds.length || !backgrounds.every(validHex)) return null;
  const key = JSON.stringify([colors, backgrounds, gradient]);
  if (palettes.has(key)) return palettes.get(key)!;
  const endpoints = gradient === "closed" ? [...colors, colors[0]!] : colors;
  const source = gradient ? usernameGradientStops(endpoints) : colors;
  const result = adjust(source, backgrounds);
  if (palettes.size >= 512) palettes.delete(palettes.keys().next().value!);
  const stored = result ? Object.freeze({ colors: Object.freeze([...result]), adjusted: result.some((color, index) => color !== source[index]) }) : null;
  palettes.set(key, stored);
  return stored;
}

/** Display-only colors. Original profile/draft values are never modified. */
export function readableUsernameColors(colors: readonly string[], backgrounds: readonly string[]): readonly string[] | null {
  return displayPalette(colors, backgrounds)?.colors ?? null;
}

/** Check hue-path stops too, preserving contrast throughout every transition. */
export function readableUsernameGradient(colors: readonly string[], backgrounds: readonly string[], closed: boolean): DisplayPalette | null {
  return displayPalette(colors, backgrounds, closed ? "closed" : "open");
}
