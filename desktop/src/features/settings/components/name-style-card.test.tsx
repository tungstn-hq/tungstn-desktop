// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import type { UserProfile } from "@/generated/bindings";
import { profileCache } from "@/features/profile";
import { NameStyleCard } from "./name-style-card";

const mocks = vi.hoisted(() => ({ set: vi.fn(), clear: vi.fn(), read: vi.fn(), reduced: true }));
vi.mock("@/core/bridge/profile", async () => ({ ...await vi.importActual<typeof import("@/core/bridge/profile")>("@/core/bridge/profile"), setUsernameStyle: mocks.set, clearUsernameStyle: mocks.clear, getUserProfile: mocks.read }));
vi.mock("@/features/profile/viewer-policy", () => ({ useUsernameViewerPolicy: () => ({ show: true, animate: false, reduced: mocks.reduced, forced: false, active: true, linearGradients: true, backgrounds: { popover: ["#000000"], timeline: ["#000000"] } }) }));
vi.mock("@/features/profile/name-visibility", () => ({ useNameVisibility: (enabled: boolean) => ({ ref: { current: null }, visible: true, animated: enabled }) }));
const profile: UserProfile = { user_id: "@alice:example.org", display_name: "Alice", avatar_url: null, profile_bio: null, profile_status: null, username_style: null, username_style_state: "absent", banner_url: null, member_card_background: null, member_card_background_state: "absent" };
let container: HTMLDivElement;
let root: Root;
const button = (text: string) => [...container.querySelectorAll("button")].find((item) => item.textContent?.includes(text))!;
const click = async (text: string) => { await act(async () => button(text).click()); };
const control = (label: string) => {
  const field = [...container.querySelectorAll("label")].find((item) => item.textContent === label);
  return (field ? document.getElementById(field.htmlFor) : container.querySelector(`[aria-label="${label}"]`)) as HTMLButtonElement;
};
const select = async (label: string, option: string) => {
  const trigger = control(label);
  await act(async () => trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
  const item = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((item) => item.textContent?.includes(option))!;
  expect(item).toBeDefined();
  await act(async () => item.click());
};
beforeEach(() => { profileCache.reset(); mocks.reduced = true; mocks.set.mockReset(); mocks.clear.mockReset(); mocks.read.mockReset(); mocks.read.mockResolvedValue(profile); container = document.createElement("div"); document.body.append(container); root = createRoot(container); });
afterEach(async () => { await act(async () => root.unmount()); container.remove(); profileCache.reset(); });
const render = async (value = profile) => { await act(async () => root.render(<NameStyleCard clientId="account" profile={value} support="editable" onRetry={() => {}} onSaved={() => {}} />)); };
const enterColor = async (label: string, value: string) => {
  const input = control(label) as unknown as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

it.each([
  ["Name color", "Acid bloom", "Acid green"],
  ["Style preset", "Afterglow", "Violet pop"],
])("previews the selected animation in %s while respecting reduced motion", async (label, gradient, solid) => {
  mocks.reduced = false;
  const value: UserProfile = { ...profile, username_style_state: "valid", username_style: { version: 1, font: "fredoka", paint: { kind: "gradient", colors: ["#C8F31D", "#B026FF"], angle_deg: 90, animation: { kind: "loop_right", duration_ms: 6000, easing: "ease_out" } } } };
  await render(value);
  await act(async () => control(label).dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
  const preview = (text: string) => [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((item) => item.textContent?.includes(text))!.querySelector<HTMLSpanElement>("span[style]")!;
  expect(preview(gradient).style.getPropertyValue("--tungstn-username-duration")).toBe("6000ms");
  expect(preview(gradient).style.getPropertyValue("--tungstn-username-easing")).toBe("cubic-bezier(0, 0, 0.58, 1)");
  expect(preview(gradient).className).toContain("forward");
  expect(preview(solid).style.getPropertyValue("--tungstn-username-duration")).toBe("");
  mocks.reduced = true;
  await render(value);
  expect(preview(gradient).className).not.toContain("forward");
  expect(preview(gradient).style.getPropertyValue("--tungstn-username-duration")).toBe("");
  expect(mocks.set).not.toHaveBeenCalled();
});

it.each([
  ["Soft glow", "soft_glow"],
  ["Duotone split", "duotone_split"],
])("previews custom %s colors, restores them after toggling, and saves with a new font", async (label, hover) => {
  mocks.reduced = false;
  await render();
  await select("Font", "Fredoka");
  await act(async () => control("Hover effect").click());
  await select("Hover style", label);
  await act(async () => control("Custom hover colors").click());
  await enterColor("Effect color", "#4ade80");
  await enterColor("Second effect color", "#facc15");
  expect(mocks.set).not.toHaveBeenCalled();
  const previewColors = [...container.querySelectorAll<HTMLSpanElement>("span[style]")].map((span) => span.style.getPropertyValue("--tungstn-username-hover-color"));
  expect(previewColors).toContain("#4ADE80");
  await act(async () => control("Custom hover colors").click());
  await act(async () => control("Custom hover colors").click());
  await act(async () => control("Hover effect").click());
  await act(async () => control("Hover effect").click());
  expect((control("Effect color") as unknown as HTMLInputElement).value).toBe("#4ADE80");
  expect((control("Second effect color") as unknown as HTMLInputElement).value).toBe("#FACC15");
  mocks.set.mockImplementation((_client, value) => Promise.resolve(value));
  await click("Save style");
  expect(mocks.set).toHaveBeenCalledWith("account", { version: 1, font: "fredoka", paint: { kind: "default" }, hover, hover_colors: ["#4ADE80", "#FACC15"] });
});

it("validates hover and name colors independently and clears invalid drafts on Cancel", async () => {
  await render();
  await select("Name color", "Custom solid");
  await act(async () => control("Hover effect").click());
  await act(async () => control("Custom hover colors").click());
  await enterColor("Effect color", "#12");
  expect(button("Save style").disabled).toBe(true);
  await select("Name color", "Custom gradient");
  expect(button("Save style").disabled).toBe(true);
  await enterColor("Effect color", "#FF8800");
  expect(button("Save style").disabled).toBe(false);
  await enterColor("Color 1", "#bad");
  await act(async () => control("Custom hover colors").click());
  expect(button("Save style").disabled).toBe(true);
  await click("Cancel");
  expect(container.querySelector('[aria-invalid="true"]')).toBeNull();
  expect(button("Save style").disabled).toBe(true);
});

it.each([
  ["Soft glow", "soft_glow"],
  ["Duotone split", "duotone_split"],
])("adds and removes %s colors within the effect limit and returns to automatic when empty", async (label, hover) => {
  await render();
  await act(async () => control("Hover effect").click());
  await select("Hover style", label);
  await click("Add color");
  expect(control("Effect color")).not.toBeNull();
  expect(control("Second effect color")).toBeNull();
  expect(button("Add color").disabled).toBe(false);
  await click("Add color");
  expect(control("Second effect color")).not.toBeNull();
  expect(button("Add color").disabled).toBe(true);
  for (const label of ["Second effect color", "Effect color"]) {
    const remove = control(label).parentElement!.querySelector<HTMLButtonElement>('button[aria-label="Remove color"]')!;
    await act(async () => remove.click());
  }
  expect(control("Custom hover colors").getAttribute("aria-checked")).toBe("false");
  expect(container.textContent).toContain("Uses the effect’s automatic colors.");
  await click("Add color");
  mocks.set.mockImplementation((_client, value) => Promise.resolve(value));
  await click("Save style");
  expect(mocks.set).toHaveBeenCalledWith("account", { version: 1, font: "default", paint: { kind: "default" }, hover, hover_colors: ["#FFB85C"] });
});

it("clears custom colors when hover is disabled and leaves motion-only effects without color controls", async () => {
  const style: NonNullable<UserProfile["username_style"]> = { version: 1, font: "monoton", paint: { kind: "default" }, hover: "prism_snap", hover_colors: ["#FFB85C", "#E990DB"] };
  await render({ ...profile, username_style: style, username_style_state: "valid" });
  await select("Hover style", "Spring pop");
  expect(control("Custom hover colors")).toBeNull();
  await act(async () => control("Hover effect").click());
  mocks.set.mockImplementation((_client, value) => Promise.resolve(value));
  await click("Save style");
  expect(mocks.set).toHaveBeenCalledWith("account", { version: 1, font: "monoton", paint: { kind: "default" }, hover: undefined, hover_colors: undefined });
});

it.each([
  ["Liquid fill", "liquid_fill"],
  ["Diagonal color wipe", "diagonal_color_wipe"],
  ["Duotone split", "duotone_split"],
])("previews %s locally and publishes it only on Save", async (label, hover) => {
  await render();
  await act(async () => control("Hover effect").click());
  await select("Hover style", label);
  expect(mocks.set).not.toHaveBeenCalled();
  await act(async () => control("Hover effect").click());
  await act(async () => control("Hover effect").click());
  expect(control("Hover style").textContent).toBe(label);
  mocks.set.mockImplementation((_client, value) => Promise.resolve(value));
  await click("Save style");
  expect(mocks.set).toHaveBeenCalledWith("account", { version: 1, font: "default", paint: { kind: "default" }, hover });
});

it("keeps edits local, cancels them, and publishes only once on Save", async () => {
  await render(); await select("Font", "Bangers");
  expect(mocks.set).not.toHaveBeenCalled(); expect(button("Save style").disabled).toBe(false);
  await click("Cancel"); expect(button("Save style").disabled).toBe(true);
  await select("Font", "Bungee");
  let finish!: (value: UserProfile["username_style"]) => void;
  mocks.set.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
  await click("Save style"); await click("Save style"); expect(mocks.set).toHaveBeenCalledTimes(1);
  await act(async () => finish({ version: 1, font: "bungee", paint: { kind: "default" } }));
  expect(container.textContent).toContain("Name style published.");
});

it("stages explicit reset of an unsupported version without overwriting it on render", async () => {
  await render({ ...profile, username_style_state: "unsupported_version" });
  expect(container.querySelector("fieldset")?.disabled).toBe(true);
  expect(mocks.clear).not.toHaveBeenCalled(); await click("Reset to default");
  expect(mocks.clear).not.toHaveBeenCalled(); expect(button("Save style").disabled).toBe(false);
  mocks.clear.mockResolvedValue(null); await click("Save style"); expect(mocks.clear).toHaveBeenCalledWith("account");
});

it("keeps drafts after an uncertain write and offers read-back before retry", async () => {
  await render(); await select("Font", "Bangers"); mocks.set.mockRejectedValue(new Error("timeout"));
  await click("Save style"); expect(container.textContent).toContain("Your draft is kept"); expect(button("Save style").disabled).toBe(true);
  expect(button("Read published style")).toBeDefined();
});

it("publishes new edits made after staging a reset", async () => {
  await render(); await click("Reset to default"); await select("Font", "Bangers");
  const style = { version: 1, font: "bangers", paint: { kind: "default" } };
  mocks.set.mockResolvedValue(style); await click("Save style");
  expect(mocks.set).toHaveBeenCalledWith("account", style);
  expect(mocks.clear).not.toHaveBeenCalled();
});

it("shows adjusted previews but publishes the original palette", async () => {
  const style: NonNullable<UserProfile["username_style"]> = { version: 1, font: "pacifico", paint: { kind: "gradient", colors: ["#BAADE1", "#F472B6", "#001EFF"], angle_deg: 90, animation: { kind: "none" } } };
  await render({ ...profile, username_style: style, username_style_state: "valid" });
  expect(container.textContent).toContain("Colors adjusted for readability on this background.");
  const gradients = [...container.querySelectorAll<HTMLSpanElement>("span[style]")].map((span) => span.style.getPropertyValue("--tungstn-username-gradient")).filter(Boolean);
  expect(gradients.some((value) => !value.includes("#001EFF"))).toBe(true);
  expect(container.querySelector('input[type="color"]')).toBeNull();
  expect(
    [...container.querySelectorAll<HTMLSpanElement>('[data-slot="color-picker-trigger-swatch"]')].map(
      (swatch) => swatch.style.backgroundColor.toUpperCase(),
    ),
  ).toEqual(["#BAADE1", "#F472B6", "#001EFF"]);
  await select("Font", "Bangers"); mocks.set.mockResolvedValue({ ...style, font: "bangers" }); await click("Save style");
  expect(mocks.set).toHaveBeenCalledWith("account", { ...style, font: "bangers" });
});

it("edits animation and easing through shared controls, cancels, and saves the selected loop", async () => {
  await render(); await select("Name color", "Custom gradient");
  expect(container.querySelector('input[type="range"], input[type="checkbox"], select')).toBeNull();
  const slider = container.querySelector<HTMLElement>('[role="slider"]')!;
  expect(document.getElementById(slider.getAttribute("aria-labelledby")!)?.textContent).toContain("Angle:");
  await act(async () => slider.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })));
  expect(container.textContent).toContain("Angle: 91°");
  await act(async () => control("Animate gradient").click());
  await select("Animation style", "Left to right loop");
  await select("Easing", "Ease in · speed up");
  await select("Animation speed", "Fast (4 s)");
  await act(async () => control("Animate gradient").click());
  await act(async () => control("Animate gradient").click());
  expect(control("Animation style")?.textContent).toBe("Left to right loop");
  expect(mocks.set).not.toHaveBeenCalled();
  await click("Cancel");
  expect(button("Save style").disabled).toBe(true);
  expect(control("Animate gradient")).toBeNull();
  await select("Name color", "Custom gradient");
  await act(async () => control("Animate gradient").click());
  expect(control("Animation style")?.textContent).toBe("Back and forth");
  await select("Animation style", "Radial loop · outward");
  await select("Easing", "Ease out · slow down");
  await select("Animation speed", "Slow (10 s)");
  mocks.set.mockImplementation((_client, value) => Promise.resolve(value));
  await click("Save style");
  expect(mocks.set).toHaveBeenCalledWith("account", { version: 1, font: "default", paint: { kind: "gradient", colors: ["#A78BFA", "#F472B6"], angle_deg: 90, animation: { kind: "radial_out", duration_ms: 10000, easing: "ease_out" } } });
});

it("disables shared animation controls for a read-only profile", async () => {
  const value: UserProfile = { ...profile, username_style: { version: 1, font: "bangers", paint: { kind: "gradient", colors: ["#FFFFFF", "#AAAAAA"], angle_deg: 90, animation: { kind: "loop_right", duration_ms: 6000 } } }, username_style_state: "valid" };
  await act(async () => root.render(<NameStyleCard clientId="account" profile={value} support="read_only" onRetry={() => {}} onSaved={() => {}} />));
  const controls = container.querySelectorAll<HTMLButtonElement>('[role="switch"], [role="combobox"]');
  expect(controls.length).toBeGreaterThan(4);
  expect([...controls].every((control) => control.disabled)).toBe(true);
});

it("ignores completion after a workspace replacement", async () => {
  await render(); await select("Font", "Bangers");
  let finish!: (value: UserProfile["username_style"]) => void;
  mocks.set.mockReturnValue(new Promise((resolve) => { finish = resolve; })); await click("Save style");
  await act(async () => profileCache.reset());
  await act(async () => finish({ version: 1, font: "bangers", paint: { kind: "default" } }));
  expect(profileCache.snapshot("account", profile.user_id)?.username_style ?? null).toBeNull();
  expect(container.textContent).not.toContain("Name style published.");
});

it("groups color presets, previews the current font, and preserves hover and gradient motion", async () => {
  const style: NonNullable<UserProfile["username_style"]> = { version: 1, font: "kalam", paint: { kind: "gradient", colors: ["#FFFFFF", "#AAAAAA"], angle_deg: 45, animation: { kind: "loop_right", duration_ms: 4000, easing: "ease_out" } }, hover: "duotone_split", hover_colors: ["#FFB85C", "#E990DB"] };
  await render({ ...profile, username_style: style, username_style_state: "valid" });
  await act(async () => control("Name color").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
  expect([...document.querySelectorAll('[data-slot="select-label"]')].map((el) => el.textContent)).toEqual(["Default", "Solid", "Gradient"]);
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) => el.textContent?.includes("Holo mist"))!;
  expect(option.textContent).toContain("Alice");
  expect(option.querySelector('span[style*="--tungstn-username-gradient"]')?.className).toContain("kalam");
  await act(async () => option.click());
  expect(control("Font").textContent).toBe("Kalam");
  expect(control("Name color").textContent).toBe("Holo mist");
  expect(mocks.set).not.toHaveBeenCalled();
  mocks.set.mockImplementation((_client, value) => Promise.resolve(value));
  await click("Save style");
  expect(mocks.set).toHaveBeenCalledWith("account", { ...style, paint: { ...style.paint, colors: ["#E8D5E0", "#C9D8F0", "#D6E8E0"] } });
});

it("previews font and palette presets inline, clears replaced invalid colors, and supports Cancel", async () => {
  await render();
  await select("Name color", "Custom gradient");
  await enterColor("Color 1", "#bad");
  expect(button("Save style").disabled).toBe(true);
  await act(async () => control("Style preset").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) => el.textContent?.includes("Afterglow"))!;
  expect(option.textContent).toContain("Alice");
  expect(option.querySelector('span[style*="--tungstn-username-gradient"]')?.className).toContain("audiowide");
  await act(async () => option.click());
  expect(control("Style preset").textContent).toBe("Afterglow");
  expect(control("Name color").textContent).toBe("Electric twilight");
  expect(control("Font").textContent).toBe("Audiowide");
  expect(container.querySelector('[aria-invalid="true"]')).toBeNull();
  expect(button("Save style").disabled).toBe(false);
  expect(mocks.set).not.toHaveBeenCalled();
  await click("Cancel");
  expect(control("Style preset").textContent).toBe("Custom style");
  expect(control("Name color").textContent).toBe("Default");
  await select("Style preset", "Violet pop");
  mocks.set.mockImplementation((_client, value) => Promise.resolve(value));
  await click("Save style");
  expect(mocks.set).toHaveBeenCalledWith("account", { version: 1, font: "lilita_one", paint: { kind: "solid", color: "#B026FF" } });
});
