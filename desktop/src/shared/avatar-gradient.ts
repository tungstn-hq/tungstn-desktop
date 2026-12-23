interface RgbColor {
  r: number;
  g: number;
  b: number;
}

interface HslColor {
  h: number;
  s: number;
  l: number;
}

export const AVATAR_FALLBACK_TEXT_SHADOW = "0 1px 1px rgba(0, 0, 0, 0.22)";

const SPACE_RAIL_COLOR_PALETTE = [
  "#6366f1", "#8b5cf6", "#ec4899", "#f43f5e",
  "#f97316", "#eab308", "#22c55e", "#14b8a6",
  "#3b82f6", "#06b6d4",
];

export function spaceRailAvatarColor(id: string): string {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = ((h * 31) + id.charCodeAt(i)) >>> 0;
  return SPACE_RAIL_COLOR_PALETTE[h % SPACE_RAIL_COLOR_PALETTE.length] ?? SPACE_RAIL_COLOR_PALETTE[0]!;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function wrapHue(value: number): number {
  return ((value % 360) + 360) % 360;
}

function parseHexColor(value: string): RgbColor | null {
  const match = value.trim().match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (!match) return null;

  const raw = match[1]!;
  const hex = raw.length === 3
    ? Array.from(raw).map((character) => character + character).join("")
    : raw;
  const numberValue = Number.parseInt(hex, 16);
  return {
    r: (numberValue >> 16) & 255,
    g: (numberValue >> 8) & 255,
    b: numberValue & 255,
  };
}

function rgbToHsl({ r, g, b }: RgbColor): HslColor {
  const red = r / 255;
  const green = g / 255;
  const blue = b / 255;
  const max = Math.max(red, green, blue);
  const min = Math.min(red, green, blue);
  const lightness = (max + min) / 2;

  if (max === min) return { h: 0, s: 0, l: lightness * 100 };

  const delta = max - min;
  const saturation = delta / (1 - Math.abs(2 * lightness - 1));
  let hue = 0;
  if (max === red) hue = 60 * (((green - blue) / delta) % 6);
  else if (max === green) hue = 60 * ((blue - red) / delta + 2);
  else hue = 60 * ((red - green) / delta + 4);

  return {
    h: wrapHue(hue),
    s: saturation * 100,
    l: lightness * 100,
  };
}

function hueToRgb(p: number, q: number, t: number): number {
  let next = t;
  if (next < 0) next += 1;
  if (next > 1) next -= 1;
  if (next < 1 / 6) return p + (q - p) * 6 * next;
  if (next < 1 / 2) return q;
  if (next < 2 / 3) return p + (q - p) * (2 / 3 - next) * 6;
  return p;
}

function hslToHex(hue: number, saturation: number, lightness: number): string {
  const h = wrapHue(hue) / 360;
  const s = clamp(saturation, 0, 100) / 100;
  const l = clamp(lightness, 0, 100) / 100;

  let r = l;
  let g = l;
  let b = l;

  if (s !== 0) {
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    r = hueToRgb(p, q, h + 1 / 3);
    g = hueToRgb(p, q, h);
    b = hueToRgb(p, q, h - 1 / 3);
  }

  return `#${[r, g, b]
    .map((channel) => Math.round(channel * 255).toString(16).padStart(2, "0"))
    .join("")}`;
}

function rgbToRgba(value: RgbColor, alpha: number): string {
  return `rgba(${value.r}, ${value.g}, ${value.b}, ${alpha})`;
}

function hslToRgb(hue: number, saturation: number, lightness: number): RgbColor {
  const h = wrapHue(hue) / 360;
  const s = clamp(saturation, 0, 100) / 100;
  const l = clamp(lightness, 0, 100) / 100;

  let r = l;
  let g = l;
  let b = l;

  if (s !== 0) {
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    r = hueToRgb(p, q, h + 1 / 3);
    g = hueToRgb(p, q, h);
    b = hueToRgb(p, q, h - 1 / 3);
  }

  return {
    r: Math.round(r * 255),
    g: Math.round(g * 255),
    b: Math.round(b * 255),
  };
}

export function avatarFallbackBackground(baseColor: string): string {
  const base = baseColor.trim();
  const parsed = parseHexColor(base);
  if (!parsed) {
    return [
      `radial-gradient(120% 100% at 18% 12%, color-mix(in oklch, ${base} 74%, white) 0%, transparent 48%)`,
      `radial-gradient(105% 95% at 88% 22%, color-mix(in oklch, ${base} 72%, var(--color-primary)) 0%, transparent 52%)`,
      `radial-gradient(105% 120% at 54% 114%, color-mix(in oklch, ${base} 70%, black) 0%, transparent 58%)`,
      `linear-gradient(145deg, color-mix(in oklch, ${base} 92%, white) 0%, ${base} 54%, color-mix(in oklch, ${base} 78%, black) 100%)`,
    ].join(", ");
  }

  const { h, s, l } = rgbToHsl(parsed);
  const saturation = clamp(s - 4, 48, 72);
  const baseStop = hslToHex(h, saturation, clamp(l, 38, 50));
  const softStop = rgbToRgba(hslToRgb(h - 10, clamp(saturation + 2, 50, 74), clamp(l + 13, 50, 60)), 0.84);
  const accentStop = rgbToRgba(hslToRgb(h + 26, clamp(saturation - 10, 42, 62), clamp(l + 2, 38, 48)), 0.7);
  const deepStop = hslToHex(h + 8, clamp(saturation - 14, 38, 58), clamp(l - 18, 20, 32));

  return [
    `radial-gradient(120% 100% at 18% 12%, ${softStop} 0%, rgba(255, 255, 255, 0) 48%)`,
    `radial-gradient(105% 95% at 88% 22%, ${accentStop} 0%, rgba(255, 255, 255, 0) 52%)`,
    `radial-gradient(105% 120% at 54% 114%, ${deepStop} 0%, rgba(255, 255, 255, 0) 58%)`,
    `linear-gradient(145deg, ${baseStop} 0%, ${baseStop} 54%, ${deepStop} 100%)`,
  ].join(", ");
}
