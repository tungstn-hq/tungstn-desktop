import type { UsernameAnimation, UsernameFont, UsernameHoverEffect, UsernamePaint, UsernameStyle, UsernameStyleState } from "@/generated/bindings";
import { usernameAnimationDurations, usernameAnimationKinds, usernameEasings } from "./username-animation";

export const usernameFonts: readonly UsernameFont[] = ["default", "bungee", "bangers", "press_start_2p", "rubik_glitch", "rubik_wet_paint", "creepster", "pirata_one", "pacifico", "audiowide", "righteous", "kalam", "rye", "berkshire_swash", "fredoka", "monoton", "limelight", "lilita_one", "rubik_puddles", "rubik_moonrocks"];
export const usernameHoverEffects: readonly UsernameHoverEffect[] = ["soft_glow", "shine_sweep", "tiny_lift", "color_echo", "spring_pop", "prism_snap", "micro_tilt", "soft_text_roll", "dimensional_roll", "liquid_fill", "diagonal_color_wipe", "duotone_split"];
const fontSet = new Set<string>(usernameFonts);
export const defaultUsernameStyle: UsernameStyle = { version: 1, font: "default", paint: { kind: "default" } };
export const validHex = (value: unknown): value is string => typeof value === "string" && /^#[0-9a-fA-F]{6}$/.test(value);

function own(input: unknown, key: string): unknown {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  return Object.getOwnPropertyDescriptor(input, key)?.value;
}

function paint(input: unknown): UsernamePaint {
  const kind = own(input, "kind");
  const color = own(input, "color");
  if (kind === "solid" && validHex(color)) return { kind, color: color.toUpperCase() };
  const colors = own(input, "colors");
  const angle = own(input, "angle_deg");
  if (kind !== "gradient" || !Array.isArray(colors) || colors.length < 2 || colors.length > 4 || !colors.every(validHex) || typeof angle !== "number" || !Number.isInteger(angle) || angle < 0 || angle > 359) return { kind: "default" };
  const animationInput = own(input, "animation");
  const duration = own(animationInput, "duration_ms");
  const animationKind = usernameAnimationKinds.find((kind) => kind === own(animationInput, "kind"));
  const easingInput = own(animationInput, "easing");
  const easing = usernameEasings.find((value) => value === easingInput);
  let animation: UsernameAnimation = { kind: "none" };
  if (animationKind && typeof duration === "number" && usernameAnimationDurations.some((value) => value === duration) && (easingInput == null || easing)) {
    const timing = easing ? { easing } : {};
    animation = { kind: animationKind, duration_ms: duration, ...timing };
  }
  return { kind, colors: colors.map((color: string) => color.toUpperCase()), angle_deg: angle, animation };
}

/** Recheck IPC, drafts, and caches before anything reaches the CSS constructor. */
export function decodeUsernameStyle(input: unknown): { style: UsernameStyle | null; state: UsernameStyleState } {
  if (input === undefined) return { style: null, state: "absent" };
  if (!input || typeof input !== "object" || Array.isArray(input)) return { style: null, state: "invalid" };
  try {
    if (new TextEncoder().encode(JSON.stringify(input)).length > 2048) return { style: null, state: "invalid" };
  } catch { return { style: null, state: "invalid" }; }
  const version = own(input, "version");
  if (typeof version !== "number" || !Number.isInteger(version) || version < 0) return { style: null, state: "invalid" };
  if (version !== 1) return { style: null, state: "unsupported_version" };
  const font = own(input, "font");
  const hover = usernameHoverEffects.find((effect) => effect === own(input, "hover"));
  const colors = own(input, "hover_colors");
  const hoverColors = hover && Array.isArray(colors) && colors.length >= 1 && colors.length <= 2 && colors.every(validHex) ? colors.map((color: string) => color.toUpperCase()) : undefined;
  return { state: "valid", style: { version: 1, font: typeof font === "string" && fontSet.has(font) ? font as UsernameFont : "default", paint: paint(own(input, "paint")), ...(hover ? { hover } : {}), ...(hoverColors ? { hover_colors: hoverColors } : {}) } };
}

export function canonicalUsernameStyle(style: UsernameStyle): UsernameStyle | null {
  return style.font === "default" && style.paint.kind === "default" && !style.hover ? null : style;
}
