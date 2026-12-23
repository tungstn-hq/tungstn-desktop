import type { UsernameFont, UsernameHoverEffect } from "@/generated/bindings";
import { decodeUsernameStyle } from "./username-style";
import { readableUsernameColors, readableUsernameGradient } from "./username-colors";
import { usernameAnimationEasing, usernameEasingCss } from "./username-animation";
import classes from "./username.module.css";

export type UsernameSurface = "footer" | "timeline" | "timeline-mention" | "timeline-highlight" | "member" | "compact" | "reply" | "reply-mention" | "reply-highlight" | "popover";
export interface UsernameSurfacePolicy {
  show: boolean;
  animate: boolean;
  forcedColors: boolean;
  linearGradients: boolean;
  backgrounds: readonly string[];
  compact: boolean;
  hover?: boolean;
  tagColor?: string | null;
}
export interface UsernameVariables {
  "--tungstn-username-color"?: string;
  "--tungstn-username-echo"?: string;
  "--tungstn-username-hover-color"?: string;
  "--tungstn-username-hover-secondary"?: string;
  "--tungstn-username-gradient"?: string;
  "--tungstn-username-duration"?: string;
  "--tungstn-username-easing"?: string;
  "--tungstn-username-start"?: string;
  "--tungstn-username-end"?: string;
}
export interface UsernamePresentation {
  fontClass: string;
  paintClass: string;
  animationClass: string;
  hoverClass: string;
  variables: UsernameVariables;
  paintFallback: boolean;
  paintAdjusted: boolean;
}

const fontClasses = new Map<UsernameFont, string>([
  ["default", ""], ["bungee", classes.bungee!], ["bangers", classes.bangers!],
  // Keep the published pixel-style ID compatible with existing profiles; rendered with Pixelify Sans.
  ["press_start_2p", classes.pixel!], ["rubik_glitch", classes.glitch!],
  ["rubik_wet_paint", classes.paint!], ["creepster", classes.horror!],
  ["pirata_one", classes.gothic!], ["pacifico", classes.surf!],
  ["audiowide", classes.audiowide!],
  ["righteous", classes.righteous!],
  ["kalam", classes.kalam!],
  ["rye", classes.rye!],
  ["berkshire_swash", classes.berkshire_swash!],
  ["fredoka", classes.fredoka!], ["monoton", classes.monoton!],
  ["limelight", classes.limelight!], ["lilita_one", classes.lilita_one!],
  ["rubik_puddles", classes.rubik_puddles!], ["rubik_moonrocks", classes.rubik_moonrocks!],
]);

const hoverClasses = new Map<UsernameHoverEffect, string>([
  ["soft_glow", classes.hoverGlow!], ["shine_sweep", classes.hoverShine!],
  ["tiny_lift", classes.hoverLift!], ["color_echo", classes.hoverEcho!],
  ["spring_pop", classes.hoverSpring!], ["prism_snap", classes.hoverPrism!],
  ["micro_tilt", classes.hoverTilt!], ["soft_text_roll", classes.hoverRoll!],
  ["dimensional_roll", classes.hoverDimensional!],
  ["liquid_fill", classes.hoverLiquid!], ["diagonal_color_wipe", classes.hoverDiagonal!],
  ["duotone_split", classes.hoverDuotone!],
]);

function applyTagColor(result: UsernamePresentation, policy: UsernameSurfacePolicy): UsernamePresentation {
  const rawTagColor = policy.tagColor?.trim().toUpperCase();
  if (!rawTagColor || policy.forcedColors) return result;
  const readable = readableUsernameColors([rawTagColor], policy.backgrounds);
  if (!readable) return result;
  result.paintFallback = false;
  result.paintAdjusted = readable[0] !== rawTagColor;
  result.variables["--tungstn-username-color"] = readable[0]!;
  result.paintClass = classes.solid!;
  return result;
}

/** The sole choices-to-CSS boundary. Every property and class is application owned. */
export function buildUsernamePresentation(input: unknown, policy: UsernameSurfacePolicy): UsernamePresentation {
  const result: UsernamePresentation = { fontClass: "", paintClass: "", animationClass: "", hoverClass: "", variables: {}, paintFallback: false, paintAdjusted: false };
  const style = decodeUsernameStyle(input).style;
  if (!style || !policy.show) return applyTagColor(result, policy);
  result.fontClass = fontClasses.get(style.font) ?? "";
  if (policy.hover && !policy.forcedColors && style.hover) result.hoverClass = hoverClasses.get(style.hover) ?? "";
  const paint = style.paint;
  if (result.hoverClass && (style.hover_colors || ["liquid_fill", "diagonal_color_wipe", "duotone_split"].includes(style.hover ?? ""))) {
    // Reuse gradient endpoints; plain names get the preview's warm accent pair.
    const accents = paint.kind === "gradient" ? [paint.colors[paint.colors.length - 1]!, paint.colors[0]!] : ["#FFB85C", "#E990DB"];
    const hoverColors = readableUsernameColors(style.hover_colors ?? accents, policy.backgrounds);
    if (hoverColors) {
      result.variables["--tungstn-username-hover-color"] = hoverColors[0]!;
      result.variables["--tungstn-username-hover-secondary"] = hoverColors[1] ?? hoverColors[0]!;
    } else result.hoverClass = "";
  }
  // Role tag color overrides default and solid username styles; gradient and animated styles keep winning.
  if (paint.kind !== "gradient" && policy.tagColor) {
    const tagged = applyTagColor(result, policy);
    if (tagged.variables["--tungstn-username-color"]) {
      if (tagged.hoverClass && style.hover === "color_echo") {
        tagged.variables["--tungstn-username-echo"] = tagged.variables["--tungstn-username-color"];
      }
      return tagged;
    }
  }
  if (paint.kind === "default") return result;
  const original = paint.kind === "solid" ? [paint.color] : paint.colors;
  const colors = readableUsernameColors(original, policy.backgrounds);
  if (policy.forcedColors || !colors || (paint.kind === "gradient" && !policy.linearGradients)) {
    result.paintFallback = true;
    return result;
  }
  if (result.hoverClass && style.hover === "color_echo") result.variables["--tungstn-username-echo"] = colors[colors.length - 1]!;
  result.paintAdjusted = colors.some((color, index) => color !== original[index]);
  result.variables["--tungstn-username-color"] = colors[0]!;
  result.paintClass = classes.solid!;
  if (paint.kind === "solid") return result;
  const animation = paint.animation;
  const closed = animation.kind !== "none" && animation.kind !== "shift";
  const gradient = readableUsernameGradient(original, policy.backgrounds, closed);
  if (!gradient) { result.paintFallback = true; return result; }
  result.paintAdjusted = gradient.adjusted;
  result.variables["--tungstn-username-color"] = gradient.colors[0]!;
  result.paintClass = classes.gradient!;
  result.variables["--tungstn-username-gradient"] = `linear-gradient(${paint.angle_deg}deg in srgb-linear, ${gradient.colors.join(", ")})`;
  if (closed) {
    // Close the palette with its first color. Moving every stop by one full
    // period produces the exact same image at each loop boundary.
    const stops = gradient.colors.map((color, index) => `${color} calc(${Number((index * 100 / (gradient.colors.length - 1)).toFixed(4))}% + var(--tungstn-username-phase))`).join(", ");
    const radial = animation.kind === "radial_out" || animation.kind === "radial_in";
    result.paintClass += ` ${classes.cyclic}`;
    result.variables["--tungstn-username-gradient"] = radial
      ? `repeating-radial-gradient(ellipse farthest-corner at center in srgb-linear, ${stops})`
      : `repeating-linear-gradient(90deg in srgb-linear, ${stops})`;
  }
  if (animation.kind === "none" || !policy.animate) return result;
  result.variables["--tungstn-username-duration"] = `${animation.duration_ms}ms`;
  result.variables["--tungstn-username-easing"] = usernameEasingCss(usernameAnimationEasing(animation));
  if (animation.kind === "shift") {
    const radians = paint.angle_deg * Math.PI / 180;
    const x = Math.round(50 * Math.sin(radians));
    const y = Math.round(-50 * Math.cos(radians));
    result.animationClass = classes.shift!;
    result.variables["--tungstn-username-start"] = `${50 - x}% ${50 - y}%`;
    result.variables["--tungstn-username-end"] = `${50 + x}% ${50 + y}%`;
  } else {
    result.animationClass = animation.kind === "loop_right" || animation.kind === "radial_out" ? classes.forward! : classes.reverse!;
  }
  return result;
}
