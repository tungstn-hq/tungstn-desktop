import type { UsernameAnimation, UsernameEasing } from "@/generated/bindings";

export const usernameAnimationKinds = ["shift", "loop_right", "loop_left", "radial_out", "radial_in"] as const;
export const usernameEasings: readonly UsernameEasing[] = ["linear", "ease_in_out", "ease_in", "ease_out"];
export const usernameAnimationDurations = [4000, 6000, 10000] as const;

export function usernameAnimationEasing(animation: UsernameAnimation): UsernameEasing {
  if (animation.kind === "none") return "linear";
  const defaultEasing = animation.kind === "shift" ? "ease_in_out" : "linear";
  return animation.easing ?? defaultEasing;
}

/** Fixed application-owned timing functions; profile data never supplies CSS. */
export function usernameEasingCss(easing: UsernameEasing): string {
  switch (easing) {
    case "linear": return "linear";
    case "ease_in": return "cubic-bezier(0.42, 0, 1, 1)";
    case "ease_out": return "cubic-bezier(0, 0, 0.58, 1)";
    case "ease_in_out": return "cubic-bezier(0.42, 0, 0.58, 1)";
  }
}
