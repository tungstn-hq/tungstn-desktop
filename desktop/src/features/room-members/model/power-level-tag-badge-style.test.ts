import { describe, expect, it } from "vitest";
import {
  darkenRoleBadgeColor,
  powerLevelTagBadgeStyle,
} from "./power-level-tag-badge-style";

function relativeLuminanceHex(hex: string): number {
  const channel = (offset: number) => {
    const value = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

describe("power-level-tag-badge-style", () => {
  it("returns null/undefined when no valid hex role color is set", () => {
    expect(darkenRoleBadgeColor(null)).toBeNull();
    expect(darkenRoleBadgeColor(undefined)).toBeNull();
    expect(darkenRoleBadgeColor("")).toBeNull();
    expect(darkenRoleBadgeColor("rebeccapurple")).toBeNull();
    expect(darkenRoleBadgeColor("#abc")).toBeNull();
    expect(powerLevelTagBadgeStyle(null)).toBeUndefined();
    expect(powerLevelTagBadgeStyle("invalid")).toBeUndefined();
  });

  it("produces a 1-tint darker shade than the selected role color", () => {
    for (const hex of ["#6366F1", "#30A46C", "#00aa88", "#FACC15", "#EF4444", "#BD9400", "#96F264", "#FFFFFF"]) {
      const darkened = darkenRoleBadgeColor(hex);
      expect(darkened).toMatch(/^#[0-9A-F]{6}$/);
      expect(darkened).not.toBe(hex.toUpperCase());
      expect(relativeLuminanceHex(darkened!)).toBeLessThan(relativeLuminanceHex(hex));
    }

    // Pure black stays pure black without underflowing
    expect(darkenRoleBadgeColor("#000000")).toBe("#000000");
  });

  it("picks an accessible contrasting text color for both dark and bright role fills", () => {
    const indigo = powerLevelTagBadgeStyle("#6366F1");
    expect(indigo?.color).toBe("#FFFFFF");

    const yellow = powerLevelTagBadgeStyle("#FACC15");
    expect(yellow?.color).toBe("#111111");

    const white = powerLevelTagBadgeStyle("#FFFFFF");
    expect(white?.color).toBe("#111111");

    const black = powerLevelTagBadgeStyle("#000000");
    expect(black?.color).toBe("#FFFFFF");
  });
});
