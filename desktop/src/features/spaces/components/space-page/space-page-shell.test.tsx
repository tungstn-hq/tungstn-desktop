// @vitest-environment happy-dom

import { createElement, createRef } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { launchSpace } from "@/test/launch-fixtures";
import {
  SpaceHero,
  SpacePageBackground,
  type SpacePageMetrics,
  SpaceStickyHeader,
} from "./space-page-shell";

function makeMetrics(
  overrides: Partial<SpacePageMetrics> = {},
): SpacePageMetrics {
  return {
    displayedRoomCount: 6,
    displayedSpaceCount: 0,
    memberCount: 14,
    spaceUnreadCount: 0,
    countsReady: true,
    roomCountLabel: (count) => (count === 1 ? `${count} room` : `${count} rooms`),
    spaceCountLabel: (count) => (count === 1 ? `${count} space` : `${count} spaces`),
    memberCountLabel: (count) => (count === 1 ? `${count} member` : `${count} members`),
    unreadCountLabel: (count) => `${count} unread`,
    ...overrides,
  };
}

describe("space-page-shell", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("masks SpacePageBackground so ambient glow fades beneath the hero", async () => {
    await act(async () => {
      root.render(
        createElement(SpacePageBackground, {
          clientId: "alice@example.org",
          bannerUrl: null,
          heroColor: "#6366f1",
        }),
      );
    });

    const backdrop = container.firstElementChild as HTMLElement | null;
    expect(backdrop?.className).toContain(
      "[mask-image:linear-gradient(to_bottom,black_0%,transparent_55%)]",
    );
  });

  it("renders a compact banner, cutout 4xl avatar, calm inline metadata, and omits empty topic", async () => {
    const space = launchSpace({
      display_name: "Engineering",
      banner_url: null,
      topic: null,
    });

    await act(async () => {
      root.render(
        createElement(SpaceHero, {
          space,
          heroRef: createRef<HTMLDivElement>(),
          heroColor: "#6366f1",
          metrics: makeMetrics({
            displayedRoomCount: 6,
            displayedSpaceCount: 0,
            memberCount: 14,
            spaceUnreadCount: 0,
          }),
          actions: null,
        }),
      );
    });

    const heroRoot = container.firstElementChild as HTMLElement;
    const banner = heroRoot.firstElementChild as HTMLElement;
    expect(banner.className).toContain("rounded-2xl");
    expect(banner.className).not.toContain("rounded-3xl");
    expect(banner.className).toContain("h-20");

    const avatar = container.querySelector<HTMLElement>('[data-slot="avatar"]');
    expect(avatar?.getAttribute("data-size")).toBe("4xl");
    expect(avatar?.className).toContain("ring-4");
    expect(avatar?.className).toContain("ring-background");
    expect(avatar?.className).toContain("bg-background");

    const heading = container.querySelector("h1");
    expect(heading?.textContent).toBe("Engineering");
    expect(heading?.className).toContain("text-2xl");
    expect(heading?.className).toContain("leading-8");

    // No redundant SPACE eyebrow and no fallback description boilerplate.
    expect(container.textContent).not.toContain("This space organizes");
    expect(container.querySelectorAll("p")).toHaveLength(0);

    // Inline metadata replaces bordered pills and hides 0 spaces / 0 unread.
    expect(container.querySelector(".rounded-full.border")).toBeNull();
    expect(container.textContent).toContain("6 rooms");
    expect(container.textContent).toContain("14 members");
    expect(container.textContent).not.toContain("0 spaces");
    expect(container.textContent).not.toContain("0 unread");
  });

  it("preserves full 5:2 banner aspect without height cropping, constrains topic width, and accents unread counts", async () => {
    const space = launchSpace({
      display_name: "Design",
      banner_url: "mxc://example.org/banner123",
      topic: "Shared design systems and critiques.",
    });

    await act(async () => {
      root.render(
        createElement(SpaceHero, {
          space,
          heroRef: createRef<HTMLDivElement>(),
          heroColor: "#14b8a6",
          metrics: makeMetrics({
            displayedRoomCount: 3,
            displayedSpaceCount: 2,
            memberCount: 9,
            spaceUnreadCount: 4,
          }),
          actions: null,
        }),
      );
    });

    const banner = container.firstElementChild?.firstElementChild as HTMLElement;
    expect(banner.className).toContain("aspect-[5/2]");
    expect(banner.className).not.toContain("max-h-");
    expect(banner.className).toContain("rounded-2xl");

    const topic = container.querySelector("p");
    expect(topic?.textContent).toBe("Shared design systems and critiques.");
    expect(topic?.className).toContain("max-w-2xl");
    expect(topic?.className).toContain("wrap-anywhere");
    expect(topic?.className).not.toContain("px-3");

    expect(container.textContent).toContain("3 rooms");
    expect(container.textContent).toContain("2 spaces");
    expect(container.textContent).toContain("9 members");
    const unreadSpan = Array.from(container.querySelectorAll("span")).find(
      (element) => element.textContent === "4 unread",
    );
    expect(unreadSpan?.className).toContain("text-primary");
  });

  it("does not flash 0 rooms while root contents are still loading", async () => {
    const space = launchSpace({ display_name: "Loading Space" });

    await act(async () => {
      root.render(
        createElement(SpaceHero, {
          space,
          heroRef: createRef<HTMLDivElement>(),
          heroColor: "#6366f1",
          metrics: makeMetrics({
            displayedRoomCount: 0,
            displayedSpaceCount: 0,
            memberCount: 0,
            spaceUnreadCount: 0,
            countsReady: false,
          }),
          actions: null,
        }),
      );
    });

    expect(container.textContent).not.toContain("0 rooms");
  });

  it("marks collapsed SpaceStickyHeader inert and aria-hidden and avoids rendering a second h1", async () => {
    const space = launchSpace({ display_name: "Engineering" });

    await act(async () => {
      root.render(
        createElement(SpaceStickyHeader, {
          space,
          heroColor: "#6366f1",
          heroVisible: true,
          metrics: makeMetrics(),
          actions: null,
        }),
      );
    });

    const wrapper = container.firstElementChild as HTMLElement;
    expect(wrapper.hasAttribute("inert")).toBe(true);
    expect(wrapper.getAttribute("aria-hidden")).toBe("true");
    const header = container.querySelector("header");
    expect(header?.className).toContain("h-14");
    expect(header?.className).toContain("items-center");
    expect(container.querySelector("h1")).toBeNull();
    expect(container.querySelector("p")?.textContent).toBe("Engineering");

    await act(async () => {
      root.render(
        createElement(SpaceStickyHeader, {
          space,
          heroColor: "#6366f1",
          heroVisible: false,
          metrics: makeMetrics(),
          actions: null,
        }),
      );
    });

    expect(wrapper.hasAttribute("inert")).toBe(false);
    expect(wrapper.getAttribute("aria-hidden")).toBeNull();
  });
});
