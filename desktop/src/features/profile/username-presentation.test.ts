import { describe, expect, it, vi } from "vitest";
import fixtures from "../../../../test-fixtures/username-styles.json";
import { canonicalUsernameStyle, decodeUsernameStyle, usernameFonts, usernameHoverEffects } from "./username-style";
import { buildUsernamePresentation, type UsernameSurfacePolicy } from "./username-presentation";
import { readablePaint } from "./username-colors";

const policy: UsernameSurfacePolicy = { show: true, animate: true, forcedColors: false, linearGradients: true, backgrounds: ["#000000"], compact: false };
const gradient = { version: 1, font: "bangers", paint: { kind: "gradient", colors: ["#AAAAAA", "#FFFFFF"], angle_deg: 0, animation: { kind: "shift", duration_ms: 6000 } } };

describe("username presentation trust boundary", () => {
  it.each(fixtures)("decodes the shared $name fixture", (fixture) => {
    expect(decodeUsernameStyle(fixture.input)).toEqual({ state: fixture.state, style: fixture.style });
  });
  it("rejects oversized UTF-8, cycles, inherited fields, invalid numbers, and excessive stops", () => {
    expect(decodeUsernameStyle({ ...gradient, extra: "é".repeat(2048) }).state).toBe("invalid");
    const cycle: Record<string, unknown> = {}; cycle.cycle = cycle;
    expect(decodeUsernameStyle(cycle).state).toBe("invalid");
    expect(decodeUsernameStyle(Object.create(gradient)).state).toBe("invalid");
    for (const angle of [NaN, Infinity, -1, 360, 4.2, "90", false]) {
      expect(decodeUsernameStyle({ ...gradient, paint: { ...gradient.paint, angle_deg: angle } }).style?.paint).toEqual({ kind: "default" });
    }
    expect(decodeUsernameStyle({ ...gradient, paint: { ...gradient.paint, colors: Array(5).fill("#FFFFFF") } }).style?.paint).toEqual({ kind: "default" });
  });
  it.each(usernameFonts.filter((font) => font !== "default"))("renders %s at full and compact sizes", (font) => {
    const style = { version: 1, font, paint: { kind: "default" } };
    const full = buildUsernamePresentation(style, policy);
    expect(full.fontClass).not.toBe("");
    expect(buildUsernamePresentation(style, { ...policy, compact: true }).fontClass).toBe(full.fontClass);
  });
  it.each(usernameHoverEffects)("preserves hover-only %s styles and respects viewer policy", (hover) => {
    const style = { version: 1, font: "default" as const, paint: { kind: "default" as const }, hover };
    expect(canonicalUsernameStyle(style)).toEqual(style);
    expect(buildUsernamePresentation(style, { ...policy, hover: true }).hoverClass).not.toBe("");
    expect(buildUsernamePresentation(style, { ...policy, hover: false }).hoverClass).toBe("");
    expect(buildUsernamePresentation(style, { ...policy, hover: true, show: false }).hoverClass).toBe("");
    expect(buildUsernamePresentation(style, { ...policy, hover: true, forcedColors: true }).hoverClass).toBe("");
    expect(canonicalUsernameStyle({ ...style, font: "default", hover: undefined })).toBeNull();
  });
  it.each(["liquid_fill", "diagonal_color_wipe", "duotone_split"])("uses readable colors for %s without changing saved paint", (hover) => {
    const style = { ...gradient, hover };
    const before = JSON.stringify(style);
    const output = buildUsernamePresentation(style, { ...policy, hover: true });
    expect(output.variables["--tungstn-username-hover-color"]).toBe("#FFFFFF");
    expect(output.variables["--tungstn-username-hover-secondary"]).toBe("#AAAAAA");
    const light = buildUsernamePresentation(style, { ...policy, hover: true, backgrounds: ["#FFFFFF"] });
    expect(readablePaint([light.variables["--tungstn-username-hover-color"]!, light.variables["--tungstn-username-hover-secondary"]!], ["#FFFFFF"])).toBe(true);
    const plain = buildUsernamePresentation({ version: 1, font: "default", paint: { kind: "default" }, hover }, { ...policy, hover: true });
    expect(plain.variables["--tungstn-username-hover-color"]).toBe("#FFB85C");
    expect(plain.variables["--tungstn-username-hover-secondary"]).toBe("#E990DB");
    expect(buildUsernamePresentation(style, { ...policy, hover: true, backgrounds: [] }).hoverClass).toBe("");
    expect(JSON.stringify(style)).toBe(before);
  });
  it("keeps existing pixel selections styled at compact and full sizes", () => {
    const style = { version: 1, font: "press_start_2p", paint: { kind: "default" } };
    const full = buildUsernamePresentation(style, policy);
    expect(full.fontClass).not.toBe("");
    expect(buildUsernamePresentation(style, { ...policy, compact: true }).fontClass).toBe(full.fontClass);
  });
  it.each(["soft_glow", "shine_sweep", "tiny_lift", "color_echo", "prism_snap", "liquid_fill", "diagonal_color_wipe", "duotone_split"])("uses independent custom colors for %s and keeps the name paint", (hover) => {
    const style = { ...gradient, hover, hover_colors: ["#FFB85C", "#E990DB"] };
    const before = JSON.stringify(style);
    const output = buildUsernamePresentation(style, { ...policy, hover: true });
    expect(output.variables["--tungstn-username-hover-color"]).toBe("#FFB85C");
    expect(output.variables["--tungstn-username-hover-secondary"]).toBe("#E990DB");
    expect(output.variables["--tungstn-username-gradient"]).toBe(buildUsernamePresentation(gradient, policy).variables["--tungstn-username-gradient"]);
    const light = buildUsernamePresentation(style, { ...policy, hover: true, backgrounds: ["#FFFFFF"] });
    expect(readablePaint([light.variables["--tungstn-username-hover-color"]!, light.variables["--tungstn-username-hover-secondary"]!], ["#FFFFFF"])).toBe(true);
    expect(buildUsernamePresentation(style, { ...policy, hover: true, backgrounds: [] }).hoverClass).toBe("");
    expect(buildUsernamePresentation(style, { ...policy, hover: true, forcedColors: true }).variables).toEqual({});
    expect(buildUsernamePresentation(style, { ...policy, hover: false }).variables).not.toHaveProperty("--tungstn-username-hover-color");
    const single = buildUsernamePresentation({ ...style, paint: { kind: "default" }, hover_colors: ["#aabbcc"] }, { ...policy, hover: true });
    expect(single.variables["--tungstn-username-hover-color"]).toBe("#AABBCC");
    expect(single.variables["--tungstn-username-hover-secondary"]).toBe("#AABBCC");
    expect(JSON.stringify(style)).toBe(before);
  });
  it("constructs exactly the allowlisted variables, including vertical motion", () => {
    const output = buildUsernamePresentation(gradient, policy);
    expect(output.variables).toEqual({
      "--tungstn-username-color": "#AAAAAA",
      "--tungstn-username-gradient": "linear-gradient(0deg in srgb-linear, #AAAAAA, #FFFFFF)",
      "--tungstn-username-duration": "6000ms",
      "--tungstn-username-easing": "cubic-bezier(0.42, 0, 0.58, 1)",
      "--tungstn-username-start": "50% 100%",
      "--tungstn-username-end": "50% 0%",
    });
  });
  it("ignores forged presentation keys without network or stylesheet evaluation", () => {
    const fetch = vi.fn(); vi.stubGlobal("fetch", fetch);
    const forged = JSON.parse(JSON.stringify({ ...gradient, css: "@import 'https://evil.example';", style: { zIndex: 999, "--app-color-background": "red" }, className: "body", __proto__: "x" }));
    Object.defineProperty(forged, "__proto__", { value: { font: "url(https://evil.example/font)" }, enumerable: true });
    expect(buildUsernamePresentation(forged, policy)).toEqual(buildUsernamePresentation(gradient, policy));
    for (const font of ["__proto__", "constructor", "bangers; color:red", "@import", "x:hover"]) {
      expect(buildUsernamePresentation({ ...gradient, font }, policy).fontClass).toBe("");
    }
    expect(fetch).not.toHaveBeenCalled(); vi.unstubAllGlobals();
  });
  it("restores font, paint, and variables under viewer policy or default style", () => {
    const disabled = buildUsernamePresentation(gradient, { ...policy, show: false });
    expect(disabled.variables).toEqual({}); expect(disabled.fontClass).toBe(""); expect(disabled.animationClass).toBe("");
    expect(buildUsernamePresentation(gradient, { ...policy, animate: false }).variables).not.toHaveProperty("--tungstn-username-duration");
    expect(buildUsernamePresentation(gradient, { ...policy, forcedColors: true }).variables).toEqual({});
    expect(buildUsernamePresentation(gradient, { ...policy, linearGradients: false }).variables).toEqual({});
  });
  it.each(["loop_right", "loop_left", "radial_out", "radial_in"])("closes %s palettes for seamless loops and preserves their static frame", (kind) => {
    const value = { ...gradient, paint: { ...gradient.paint, animation: { kind, duration_ms: 4000, easing: "ease_out" } } };
    const animated = buildUsernamePresentation(value, policy);
    const image = animated.variables["--tungstn-username-gradient"]!;
    expect(image.startsWith(kind.startsWith("radial") ? "repeating-radial-gradient(" : "repeating-linear-gradient(90deg")).toBe(true);
    expect(image).toContain("#AAAAAA calc(0% + var(--tungstn-username-phase))");
    expect(image).toContain("#AAAAAA calc(100% + var(--tungstn-username-phase))");
    expect(animated.variables["--tungstn-username-easing"]).toBe("cubic-bezier(0, 0, 0.58, 1)");
    const paused = buildUsernamePresentation(value, { ...policy, animate: false });
    expect(paused.variables["--tungstn-username-gradient"]).toBe(image);
    expect(paused.animationClass).toBe("");
    expect(paused.variables).not.toHaveProperty("--tungstn-username-duration");
  });
  it("requires every stop and interactive background to pass on one luminance side", () => {
    expect(readablePaint(["#FFFFFF", "#AAAAAA"], ["#000000", "#111111"])).toBe(true);
    expect(readablePaint(["#FFFFFF", "#000000"], ["#767676"])).toBe(false);
    expect(readablePaint(["#FFFFFF", "#AAAAAA"], ["#000000", "#AAAAAA"])).toBe(false);
    expect(readablePaint(["#FFFFFF"], [])).toBe(false);
    expect(buildUsernamePresentation(gradient, { ...policy, backgrounds: ["#FFFFFF"] }).fontClass).not.toBe("");
    expect(buildUsernamePresentation(gradient, { ...policy, backgrounds: ["#FFFFFF"] }).paintAdjusted).toBe(true);
    expect(buildUsernamePresentation(gradient, { ...policy, backgrounds: ["#FFFFFF"] }).paintFallback).toBe(false);
    expect(buildUsernamePresentation(gradient, { ...policy, backgrounds: [] }).paintFallback).toBe(true);
  });
  it("preserves the saved gradient and animation when dark blue needs a lighter display color", () => {
    const value = { ...gradient, paint: { ...gradient.paint, colors: ["#BAADE1", "#F472B6", "#001EFF"] } };
    const before = JSON.stringify(value);
    const output = buildUsernamePresentation(value, { ...policy, backgrounds: ["#0A0A0A", "#151518"] });
    expect(output.paintAdjusted).toBe(true);
    expect(output.paintFallback).toBe(false);
    const image = output.variables["--tungstn-username-gradient"]!;
    expect(image.startsWith("linear-gradient(0deg in srgb-linear, #BAADE1,")).toBe(true);
    expect(image).toContain("#F472B6");
    expect(readablePaint(image.match(/#[0-9A-F]{6}/g)!, ["#0A0A0A", "#151518"])).toBe(true);
    expect(output.variables["--tungstn-username-gradient"]).not.toContain("#001EFF");
    expect(output.animationClass).not.toBe("");
    expect(JSON.stringify(value)).toBe(before);
  });
  it("applies role tag color over default and solid styles, keeps gradients winning, and enforces 4.5:1 contrast", () => {
    const plain = buildUsernamePresentation(null, { ...policy, backgrounds: ["#FFFFFF"], tagColor: "#ffff00" });
    expect(plain.paintClass).not.toBe("");
    const adjustedYellow = plain.variables["--tungstn-username-color"]!;
    expect(adjustedYellow).not.toBe("#FFFF00");
    expect(readablePaint([adjustedYellow], ["#FFFFFF"])).toBe(true);

    const solid = { version: 1, font: "bangers", paint: { kind: "solid", color: "#3366FF" } };
    const taggedSolid = buildUsernamePresentation(solid, { ...policy, tagColor: "#30a46c" });
    expect(taggedSolid.fontClass).not.toBe("");
    expect(taggedSolid.variables["--tungstn-username-color"]).toBe("#30A46C");

    const taggedGradient = buildUsernamePresentation(gradient, { ...policy, tagColor: "#30a46c" });
    expect(taggedGradient.variables["--tungstn-username-gradient"]).toContain("linear-gradient(");
    expect(taggedGradient.variables["--tungstn-username-color"]).toBe("#AAAAAA");

    const stylesOff = buildUsernamePresentation(gradient, { ...policy, show: false, tagColor: "#30a46c" });
    expect(stylesOff.fontClass).toBe("");
    expect(stylesOff.variables["--tungstn-username-gradient"]).toBeUndefined();
    expect(stylesOff.variables["--tungstn-username-color"]).toBe("#30A46C");
  });
});
