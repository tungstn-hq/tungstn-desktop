/**
 * Pure color math, curated OKLCH presets, contrast helpers, and HSV step
 * utilities backing `ColorPickerPopover`.
 */

export interface ColorPreset {
  readonly hex: string;
  readonly label: string;
}

export interface HsvColor {
  h: number;
  s: number;
  v: number;
}

export const ROLE_QUICK_COLOR_PRESETS: readonly ColorPreset[] = [
  { hex: "#E5484D", label: "Crimson" },
  { hex: "#F76B15", label: "Tangerine" },
  { hex: "#E5A000", label: "Amber" },
  { hex: "#30A46C", label: "Emerald" },
  { hex: "#12A594", label: "Teal" },
  { hex: "#3B82F6", label: "Sky" },
  { hex: "#8B5CF6", label: "Violet" },
  { hex: "#E93D82", label: "Rose" },
];

export const DEFAULT_COLOR_PRESETS: readonly ColorPreset[] = [
  ...ROLE_QUICK_COLOR_PRESETS,
  { hex: "#F27970", label: "Coral" },
  { hex: "#D4A72C", label: "Gold" },
  { hex: "#65A30D", label: "Lime" },
  { hex: "#06B6D4", label: "Cyan" },
  { hex: "#2563EB", label: "Cobalt" },
  { hex: "#6366F1", label: "Indigo" },
  { hex: "#C084FC", label: "Orchid" },
  { hex: "#64748B", label: "Slate" },
];

export const DEFAULT_FALLBACK_COLOR = "#30A46C";
export const FULL_HEX_RE = /^#[0-9A-Fa-f]{6}$/;

const HEX_BODY_6_RE = /^[0-9A-Fa-f]{6}$/;
const HEX_BODY_3_RE = /^[0-9A-Fa-f]{3}$/;

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

export function normalizeHexColor(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const body = trimmed.startsWith("#") ? trimmed.slice(1) : trimmed;
  if (HEX_BODY_6_RE.test(body)) return `#${body.toUpperCase()}`;
  if (HEX_BODY_3_RE.test(body)) {
    const upper = body.toUpperCase();
    return `#${upper[0]}${upper[0]}${upper[1]}${upper[1]}${upper[2]}${upper[2]}`;
  }
  return null;
}

export function hexToHsv(hex: string): { h: number; s: number; v: number } {
  const normalized = normalizeHexColor(hex);
  if (!normalized) return { h: 0, s: 0, v: 0 };

  const r = Number.parseInt(normalized.slice(1, 3), 16) / 255;
  const g = Number.parseInt(normalized.slice(3, 5), 16) / 255;
  const b = Number.parseInt(normalized.slice(5, 7), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;

  let h = 0;
  if (delta > 0) {
    if (max === r) h = 60 * (((g - b) / delta) % 6);
    else if (max === g) h = 60 * ((b - r) / delta + 2);
    else h = 60 * ((r - g) / delta + 4);
    if (h < 0) h += 360;
  }

  return {
    h: h === 0 ? 0 : clamp(h, 0, 360),
    s: clamp(max === 0 ? 0 : (delta / max) * 100, 0, 100),
    v: clamp(max * 100, 0, 100),
  };
}

export function hsvToHex(h: number, s: number, v: number): string {
  const safeH = Number.isFinite(h) ? ((h % 360) + 360) % 360 : 0;
  const sNorm = clamp(s, 0, 100) / 100;
  const vNorm = clamp(v, 0, 100) / 100;

  const c = vNorm * sNorm;
  const sector = safeH / 60;
  const x = c * (1 - Math.abs((sector % 2) - 1));
  const m = vNorm - c;

  let rPrime = 0;
  let gPrime = 0;
  let bPrime = 0;

  if (sector < 1) [rPrime, gPrime, bPrime] = [c, x, 0];
  else if (sector < 2) [rPrime, gPrime, bPrime] = [x, c, 0];
  else if (sector < 3) [rPrime, gPrime, bPrime] = [0, c, x];
  else if (sector < 4) [rPrime, gPrime, bPrime] = [0, x, c];
  else if (sector < 5) [rPrime, gPrime, bPrime] = [x, 0, c];
  else [rPrime, gPrime, bPrime] = [c, 0, x];

  const toByte = (channel: number) =>
    Math.round(clamp(channel + m, 0, 1) * 255)
      .toString(16)
      .padStart(2, "0")
      .toUpperCase();

  return `#${toByte(rPrime)}${toByte(gPrime)}${toByte(bPrime)}`;
}

function srgbToLinear(channel: number): number {
  return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
}

export function contrastInkForHex(hex: string): "#FFFFFF" | "#111111" {
  const normalized = normalizeHexColor(hex);
  if (!normalized) return "#FFFFFF";
  const r = srgbToLinear(Number.parseInt(normalized.slice(1, 3), 16) / 255);
  const g = srgbToLinear(Number.parseInt(normalized.slice(3, 5), 16) / 255);
  const b = srgbToLinear(Number.parseInt(normalized.slice(5, 7), 16) / 255);
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const lightContrast = 1.05 / (luminance + 0.05);
  const darkContrast = (luminance + 0.05) / 0.05560539162506155;
  return lightContrast >= darkContrast ? "#FFFFFF" : "#111111";
}

export function reconcileHsvWithExternalHex(previous: HsvColor, nextHex: string): HsvColor {
  if (hsvToHex(previous.h, previous.s, previous.v) === nextHex) return previous;
  const parsed = hexToHsv(nextHex);
  if (parsed.s === 0 || parsed.v === 0) {
    return { h: previous.h, s: parsed.s, v: parsed.v };
  }
  return parsed;
}

export function computeHsvFromSurfacePoint(
  kind: "sv" | "hue",
  current: HsvColor,
  rect: Pick<DOMRect, "left" | "top" | "width" | "height">,
  clientX: number,
  clientY: number,
): HsvColor {
  if (kind === "sv") {
    const s = rect.width > 0
      ? clamp(((clientX - rect.left) / rect.width) * 100, 0, 100)
      : current.s;
    const v = rect.height > 0
      ? clamp((1 - (clientY - rect.top) / rect.height) * 100, 0, 100)
      : current.v;
    return { h: current.h, s, v };
  }
  const h = rect.width > 0
    ? clamp(((clientX - rect.left) / rect.width) * 360, 0, 360)
    : current.h;
  return { h, s: current.s, v: current.v };
}

export function stepSvHsv(current: HsvColor, key: string, shiftKey: boolean): HsvColor | null {
  const step = shiftKey ? 10 : 2;
  switch (key) {
    case "ArrowLeft": return { ...current, s: clamp(current.s - step, 0, 100) };
    case "ArrowRight": return { ...current, s: clamp(current.s + step, 0, 100) };
    case "ArrowUp": return { ...current, v: clamp(current.v + step, 0, 100) };
    case "ArrowDown": return { ...current, v: clamp(current.v - step, 0, 100) };
    default: return null;
  }
}

export function stepHueHsv(current: HsvColor, key: string, shiftKey: boolean): HsvColor | null {
  const step = shiftKey ? 15 : 3;
  switch (key) {
    case "ArrowLeft":
    case "ArrowDown": return { ...current, h: clamp(current.h - step, 0, 360) };
    case "ArrowRight":
    case "ArrowUp": return { ...current, h: clamp(current.h + step, 0, 360) };
    case "Home": return { ...current, h: 0 };
    case "End": return { ...current, h: 360 };
    default: return null;
  }
}

export const HUE_GRADIENT =
  "linear-gradient(to right, #ff0000 0%, #ffff00 16.67%, #00ff00 33.33%, #00ffff 50%, #0000ff 66.67%, #ff00ff 83.33%, #ff0000 100%)";

export const SV_GRADIENT =
  "linear-gradient(to top, #000, transparent), linear-gradient(to right, #fff, transparent)";

export interface ActiveDrag {
  kind: "sv" | "hue";
  pointerId: number;
  rect: DOMRect;
  thumbHalfW: number;
  thumbHalfH: number;
}

export interface ColorPickerDomNodes {
  root: HTMLDivElement | null;
  svThumb: HTMLDivElement | null;
  hueThumb: HTMLDivElement | null;
  liveSwatch: HTMLSpanElement | null;
  hexInput: HTMLInputElement | null;
}

export function applyColorPickerIdleDom(
  nodes: ColorPickerDomNodes,
  hsv: HsvColor,
  hex: string,
): void {
  nodes.root?.style.setProperty("--cp-hue", String(hsv.h));
  if (nodes.svThumb) {
    nodes.svThumb.style.left = `${hsv.s}%`;
    nodes.svThumb.style.top = `${100 - hsv.v}%`;
    nodes.svThumb.style.transform = "translate3d(-50%, -50%, 0)";
  }
  if (nodes.hueThumb) {
    nodes.hueThumb.style.left = `${(hsv.h / 360) * 100}%`;
    nodes.hueThumb.style.transform = "translate3d(-50%, -50%, 0)";
  }
  if (nodes.liveSwatch) nodes.liveSwatch.style.backgroundColor = hex;
  if (nodes.hexInput && document.activeElement !== nodes.hexInput) {
    nodes.hexInput.value = hex;
  }
}

export function applyColorPickerDragDom(
  nodes: ColorPickerDomNodes,
  drag: ActiveDrag,
  hsv: HsvColor,
  hex: string,
): void {
  nodes.root?.style.setProperty("--cp-hue", String(hsv.h));
  if (drag.kind === "sv" && nodes.svThumb) {
    if (drag.rect.width > 0 && drag.rect.height > 0) {
      const xPx = (hsv.s / 100) * drag.rect.width - drag.thumbHalfW;
      const yPx = ((100 - hsv.v) / 100) * drag.rect.height - drag.thumbHalfH;
      nodes.svThumb.style.transform = `translate3d(${xPx}px, ${yPx}px, 0)`;
    } else {
      nodes.svThumb.style.left = `${hsv.s}%`;
      nodes.svThumb.style.top = `${100 - hsv.v}%`;
      nodes.svThumb.style.transform = "translate3d(-50%, -50%, 0)";
    }
  }
  if (drag.kind === "hue" && nodes.hueThumb) {
    if (drag.rect.width > 0) {
      const xPx = (hsv.h / 360) * drag.rect.width - drag.thumbHalfW;
      nodes.hueThumb.style.transform = `translate3d(${xPx}px, -50%, 0)`;
    } else {
      nodes.hueThumb.style.left = `${(hsv.h / 360) * 100}%`;
      nodes.hueThumb.style.transform = "translate3d(-50%, -50%, 0)";
    }
  }
  if (nodes.liveSwatch) nodes.liveSwatch.style.backgroundColor = hex;
  if (nodes.hexInput && document.activeElement !== nodes.hexInput) {
    nodes.hexInput.value = hex;
  }
}

interface EyeDropperResult {
  sRGBHex: string;
}

interface EyeDropperInstance {
  open: (options?: { signal?: AbortSignal }) => Promise<EyeDropperResult>;
}

export type EyeDropperConstructor = new () => EyeDropperInstance;

export function getEyeDropperConstructor(): EyeDropperConstructor | null {
  if (typeof window === "undefined" || !("EyeDropper" in window)) return null;
  const candidate = (window as Window & { EyeDropper?: unknown }).EyeDropper;
  return typeof candidate === "function" ? (candidate as EyeDropperConstructor) : null;
}
