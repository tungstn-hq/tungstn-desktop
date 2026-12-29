// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { StyledUserName } from "./styled-user-name";

vi.mock("./name-visibility", () => ({ useNameVisibility: (enabled: boolean) => ({ ref: { current: null }, visible: true, animated: enabled }) }));

vi.mock("./viewer-policy", () => ({ useUsernameViewerPolicy: () => ({ show: true, animate: false, reduced: false, forced: false, active: true, linearGradients: true, backgrounds: { timeline: ["#000000"], popover: ["#000000"], member: ["#000000"], compact: ["#000000"] } }) }));

it("previews shine without replacing real text and respects viewer motion settings", async () => {
  const container = document.createElement("div"); document.body.append(container);
  const root = createRoot(container);
  const text = '<name> " & مرحبا 😀';
  const style = { version: 1, font: "default", paint: { kind: "default" }, hover: "shine_sweep" };
  await act(async () => root.render(<StyledUserName text={text} style={style} surface="popover" authoring />));
  const name = container.firstElementChild!;
  expect(name.textContent).toBe(text);
  expect(name.children).toHaveLength(0);
  expect(name.getAttribute("data-hover-text")).toBe(text);
  expect(name.className).toContain("hoverShine");
  await act(async () => root.render(<StyledUserName text={text} style={style} surface="popover" />));
  expect(name.hasAttribute("data-hover-text")).toBe(false);
  expect(name.className).not.toContain("hoverShine");
  expect(name.textContent).toBe(text);
  await act(async () => root.unmount()); container.remove();
});

it("keeps text real and escaped, isolates siblings, and cleans virtual-row reuse", async () => {
  const container = document.createElement("div"); document.body.append(container);
  const root = createRoot(container);
  const rootStyle = document.documentElement.getAttribute("style");
  const render = (style: unknown, text: string) => <><button style={{ color: "red" }}>Sentinel</button><StyledUserName text={text} style={style} surface="timeline" /><StyledUserName text="Ordinary" surface="timeline" /></>;
  await act(async () => root.render(render({ version: 1, font: "bangers", paint: { kind: "gradient", colors: ["#AAAAAA", "#FFFFFF"], angle_deg: 0, animation: { kind: "none" } }, style: { position: "fixed" }, className: "sentinel" }, "<img src=x> مرحبا 😀")));
  const name = container.children[1] as HTMLSpanElement;
  expect(name.textContent).toBe("<img src=x> مرحبا 😀"); expect(name.children).toHaveLength(0);
  expect(name.style.getPropertyValue("--tungstn-username-gradient")).toContain("srgb-linear");
  expect(container.children[0]?.getAttribute("style")).toBe("color: red;");
  expect(container.children[2]?.getAttribute("style") ?? "").toBe("");
  expect(document.documentElement.getAttribute("style")).toBe(rootStyle);
  await act(async () => root.render(render(undefined, "Replacement")));
  expect(container.children[1]).toBe(name);
  expect(name.getAttribute("style") ?? "").toBe(""); expect(name.className).not.toContain("gradient"); expect(name.className).not.toContain("bangers");
  await act(async () => root.unmount()); container.remove();
});

it.each(["prism_snap", "micro_tilt", "soft_text_roll", "dimensional_roll", "liquid_fill", "diagonal_color_wipe", "duotone_split"])("keeps %s motion separate from gradient paint and preserves one real name", async (hover) => {
  const container = document.createElement("div"); document.body.append(container);
  const root = createRoot(container);
  const text = "A very long nickname with مرحبا and 😀";
  const style = { version: 1, font: "bungee", hover, paint: { kind: "gradient", colors: ["#AAAAAA", "#FFFFFF"], angle_deg: 90, animation: { kind: "none" } } };
  await act(async () => root.render(<StyledUserName text={text} style={style} surface="timeline" authoring />));
  const name = container.firstElementChild!;
  expect(name.textContent).toBe(text);
  expect(name.getAttribute("data-hover-text")).toBe(text);
  const motion = name.firstElementChild!;
  expect(motion.className).toContain("hoverMotion");
  expect(motion.firstElementChild!.className).toContain("gradient");
  expect(name.className).not.toMatch(/hoverShine/);
  await act(async () => root.render(<StyledUserName text={text} surface="timeline" />));
  expect(container.firstElementChild!.children).toHaveLength(0);
  expect(container.textContent).toBe(text);
  await act(async () => root.unmount()); container.remove();
});

it.each(["shift", "loop_right", "loop_left", "radial_out", "radial_in"])("shares the %s gradient clock with every layered hover effect", async (kind) => {
  const container = document.createElement("div"); document.body.append(container);
  const root = createRoot(container);
  for (const hover of ["prism_snap", "micro_tilt", "soft_text_roll", "dimensional_roll", "liquid_fill", "diagonal_color_wipe", "duotone_split"]) {
    const style = { version: 1, font: "default", hover, paint: { kind: "gradient", colors: ["#AAAAAA", "#FFFFFF"], angle_deg: 90, animation: { kind, duration_ms: 6000 } } };
    await act(async () => root.render(<StyledUserName text="Alice" style={style} surface="popover" authoring />));
    const name = container.firstElementChild!;
    expect(name.className).toContain("hoverAnimated");
    expect(name.className).toMatch(/shift|forward|reverse/);
    expect(name.firstElementChild!.className).toContain("hoverMotion");
    expect(name.firstElementChild!.firstElementChild!.className).not.toMatch(/shift|forward|reverse/);
    expect(name.textContent).toBe("Alice");
  }
  await act(async () => root.unmount()); container.remove();
});

it("applies layout-neutral Tailwind glyph bleed to names and hover pseudo-elements without clipping", async () => {
  const container = document.createElement("div"); document.body.append(container);
  const root = createRoot(container);
  const baseClasses = ["inline-block", "box-content", "h-[1lh]", "px-[0.35em]", "-mx-[0.35em]", "py-[0.4em]", "-my-[0.4em]", "overflow-hidden", "text-ellipsis", "whitespace-nowrap"];

  await act(async () => root.render(<StyledUserName text="Dicky Smabers" style={{ version: 1, font: "pacifico", paint: { kind: "gradient", colors: ["#45C6DC", "#EE78A9"], angle_deg: 90, animation: { kind: "none" } } }} surface="timeline" authoring />));
  const plain = container.firstElementChild!;
  for (const cls of baseClasses) expect(plain.className).toContain(cls);
  expect(plain.className).not.toContain("::before");
  expect(plain.className).not.toContain("::after");

  await act(async () => root.render(<StyledUserName text="Dicky Smabers" style={{ version: 1, font: "pacifico", hover: "soft_glow", paint: { kind: "gradient", colors: ["#45C6DC", "#EE78A9"], angle_deg: 90, animation: { kind: "none" } } }} surface="popover" authoring />));
  const glow = container.firstElementChild!;
  expect(glow.className).toContain("overflow-visible");
  expect(glow.className).toContain("[&::before]:px-[0.35em]");
  expect(glow.className).toContain("[&::before]:py-[0.4em]");
  expect(glow.className).not.toContain("::after");
  const motion = glow.querySelector(":scope > span")!;
  expect(motion.className).toContain("box-content");
  expect(motion.className).toContain("py-[0.4em]");
  expect(motion.className).toContain("-my-[0.4em]");
  const inner = glow.querySelector(":scope > span > span")!;
  for (const cls of baseClasses) expect(inner.className).toContain(cls);

  await act(async () => root.render(<StyledUserName text="Dicky Smabers" style={{ version: 1, font: "pacifico", hover: "shine_sweep", paint: { kind: "default" } }} surface="popover" authoring />));
  const shine = container.firstElementChild!;
  expect(shine.className).not.toContain("::before");
  expect(shine.className).toContain("[&::after]:px-[0.35em]");
  expect(shine.className).toContain("[&::after]:py-[0.4em]");

  await act(async () => root.render(<StyledUserName text="Dicky Smabers" style={{ version: 1, font: "pacifico", hover: "duotone_split", paint: { kind: "default" } }} surface="popover" authoring />));
  const duotone = container.firstElementChild!;
  expect(duotone.className).toContain("[&::before]:px-[0.35em]");
  expect(duotone.className).toContain("[&::after]:px-[0.35em]");

  await act(async () => root.render(<StyledUserName text="Dicky Smabers" style={{ version: 1, font: "pacifico", hover: "micro_tilt", paint: { kind: "default" } }} surface="popover" authoring />));
  const tilt = container.firstElementChild!;
  expect(tilt.className).not.toContain("::before");
  expect(tilt.className).not.toContain("::after");

  await act(async () => root.unmount()); container.remove();
});

it("highlights fuzzy matches inside gradient and layered-hover names while preserving raw data-hover-text", async () => {
  const container = document.createElement("div"); document.body.append(container);
  const root = createRoot(container);

  await act(async () => root.render(
    <StyledUserName
      text="Alice Example"
      highlightQuery="alce"
      style={{ version: 1, font: "pacifico", hover: "soft_text_roll", paint: { kind: "gradient", colors: ["#45C6DC", "#EE78A9"], angle_deg: 90, animation: { kind: "none" } } }}
      surface="member"
      authoring
    />,
  ));
  const layered = container.firstElementChild as HTMLElement;
  expect(layered.dataset.hoverText).toBe("Alice Example");
  expect(Array.from(layered.querySelectorAll('mark[data-slot="fuzzy-highlight"]')).map((m) => m.textContent)).toEqual(["Al", "ce"]);
  expect(layered.textContent).toBe("Alice Example");

  await act(async () => root.render(
    <StyledUserName
      text="Alice Example"
      highlightQuery=""
      style={{ version: 1, font: "pacifico", hover: "soft_text_roll", paint: { kind: "gradient", colors: ["#45C6DC", "#EE78A9"], angle_deg: 90, animation: { kind: "none" } } }}
      surface="member"
      authoring
    />,
  ));
  expect(container.querySelectorAll('mark[data-slot="fuzzy-highlight"]')).toHaveLength(0);

  await act(async () => root.unmount()); container.remove();
});

it("pauses animated member and compact usernames until hover unless authoring", async () => {
  const container = document.createElement("div"); document.body.append(container);
  const root = createRoot(container);
  const style = {
    version: 1,
    font: "default",
    paint: { kind: "gradient", colors: ["#45C6DC", "#EE78A9"], angle_deg: 90, animation: { kind: "loop_right", duration_ms: 4000 } },
  };

  for (const surface of ["member", "compact"] as const) {
    await act(async () => root.render(<StyledUserName text="Alice" style={style} surface={surface} />));
    expect((container.firstElementChild as HTMLElement).className).toContain("interactiveName");

    await act(async () => root.render(<StyledUserName text="Alice" style={style} surface={surface} authoring />));
    expect((container.firstElementChild as HTMLElement).className).not.toContain("interactiveName");
  }

  await act(async () => root.unmount()); container.remove();
});
