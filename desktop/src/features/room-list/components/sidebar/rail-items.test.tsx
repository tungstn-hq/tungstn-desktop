// @vitest-environment happy-dom

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  HomeUnreadBadge,
  RailStateIndicator,
  RailUnreadDot,
} from "./rail-items";

function renderIndicator(isActive: boolean, hasUnread: boolean): HTMLElement {
  const container = document.createElement("div");
  container.innerHTML = renderToStaticMarkup(
    createElement(RailStateIndicator, { isActive, hasUnread }),
  );
  return container.firstElementChild as HTMLElement;
}

describe("RailStateIndicator", () => {
  it("renders the persistent full-height active pill", () => {
    const indicator = renderIndicator(true, true);

    expect(indicator.dataset.state).toBe("active");
    expect(indicator.className).toContain("h-8");
    expect(indicator.className).toContain("translate-x-0");
    expect(indicator.className).not.toContain("group-hover/rail-item:h-4");
  });

  it("renders an unread dot that grows to the hover pill", () => {
    const indicator = renderIndicator(false, true);

    expect(indicator.dataset.state).toBe("unread");
    expect(indicator.className).toContain("h-2");
    expect(indicator.className).toContain("translate-x-0");
    expect(indicator.className).not.toContain("-translate-x-1/2");
    expect(indicator.className).toContain("group-hover/rail-item:h-4");
    expect(indicator.className).toContain("group-focus-within/rail-item:h-4");
  });

  it("keeps an idle marker hidden until hover or focus", () => {
    const indicator = renderIndicator(false, false);

    expect(indicator.dataset.state).toBe("idle");
    expect(indicator.className).toContain("h-0");
    expect(indicator.className).toContain("group-hover/rail-item:h-4");
    expect(indicator.className).toContain("group-focus-within/rail-item:h-4");
    expect(indicator.className).toContain("transition-[height,transform]");
    expect(indicator.className).toContain("motion-reduce:transition-none");
    expect(indicator.className).not.toContain(" transition-none");
  });
});

describe("rail notification badges", () => {
  it("sizes and centers the count badge on a squircle icon corner edge", () => {
    const container = document.createElement("div");
    container.innerHTML = renderToStaticMarkup(
      createElement(HomeUnreadBadge, { count: 8 }),
    );
    const badge = container.firstElementChild as HTMLElement;

    expect(badge.dataset.slot).toBe("rail-notification-badge");
    expect(badge.dataset.size).toBe("sm");
    expect(badge.dataset.surface).toBe("sidebar");
    expect(badge.dataset.corner).toBe("squircle");
    expect(badge.className).toContain("h-3.5");
    expect(badge.className).toContain("min-w-3.5");
    expect(badge.className).toContain("px-0.75");
    expect(badge.className).toContain("text-[0.625rem]");
    expect(badge.className).toContain("leading-none");
    expect(badge.className).toContain("-right-0.5");
    expect(badge.className).toContain("-top-0.5");
    expect(badge.className).toContain("ring-2");
    expect(badge.className).toContain("ring-sidebar");
    expect(badge.className).not.toContain("h-4");
    expect(badge.className).not.toContain("min-w-4");
    expect(badge.textContent).toBe("8");
  });

  it("centers the count badge on inactive circular icons and glides with hover radius morph", () => {
    const borderless = document.createElement("div");
    borderless.innerHTML = renderToStaticMarkup(
      createElement(HomeUnreadBadge, { count: 1, corner: "circle" }),
    );
    const spaceBadge = borderless.firstElementChild as HTMLElement;

    expect(spaceBadge.dataset.corner).toBe("circle");
    expect(spaceBadge.className).toContain("-right-0.25");
    expect(spaceBadge.className).toContain("-top-0.25");
    expect(spaceBadge.className).toContain("group-hover/rail-button:translate-x-0.25");
    expect(spaceBadge.className).toContain("group-hover/rail-button:-translate-y-0.25");
    expect(spaceBadge.className).toContain("transition-transform");
    expect(spaceBadge.className).toContain("motion-reduce:transition-none");

    const borderedInactive = document.createElement("div");
    borderedInactive.innerHTML = renderToStaticMarkup(
      createElement(HomeUnreadBadge, { count: 1, corner: "circle", bordered: true }),
    );
    const homeInactiveBadge = borderedInactive.firstElementChild as HTMLElement;

    expect(homeInactiveBadge.className).toContain("-right-0.5");
    expect(homeInactiveBadge.className).toContain("-top-0.5");
    expect(homeInactiveBadge.className).toContain("group-hover/rail-button:translate-x-0.25");
    expect(homeInactiveBadge.className).toContain("group-hover/rail-button:-translate-y-0.25");

    const borderedActive = document.createElement("div");
    borderedActive.innerHTML = renderToStaticMarkup(
      createElement(HomeUnreadBadge, { count: 140, corner: "squircle", bordered: true }),
    );
    const homeActiveBadge = borderedActive.firstElementChild as HTMLElement;

    expect(homeActiveBadge.dataset.corner).toBe("squircle");
    expect(homeActiveBadge.className).toContain("-right-0.75");
    expect(homeActiveBadge.className).toContain("-top-0.75");
    expect(homeActiveBadge.className).not.toContain("group-hover/rail-button:translate-x-0.25");
    expect(homeActiveBadge.textContent).toBe("99+");
  });

  it("matches the count badge outline to a folder container", () => {
    const container = document.createElement("div");
    container.innerHTML = renderToStaticMarkup(
      createElement(HomeUnreadBadge, { count: 8, surface: "container", corner: "squircle" }),
    );
    const badge = container.firstElementChild as HTMLElement;

    expect(badge.dataset.surface).toBe("container");
    expect(badge.dataset.corner).toBe("squircle");
    expect(badge.className).toContain("-right-0.5");
    expect(badge.className).toContain("-top-0.5");
    expect(badge.className).toContain("ring-2");
    expect(badge.className).toContain("ring-card");
    expect(badge.className).not.toContain("ring-sidebar");
  });

  it("aligns the unread dot on the same icon corner edge intersection", () => {
    const squircleContainer = document.createElement("div");
    squircleContainer.innerHTML = renderToStaticMarkup(createElement(RailUnreadDot));
    const squircleDot = squircleContainer.firstElementChild as HTMLElement;

    expect(squircleDot.dataset.slot).toBe("rail-unread-badge");
    expect(squircleDot.dataset.corner).toBe("squircle");
    expect(squircleDot.className).toContain("right-0.25");
    expect(squircleDot.className).toContain("top-0.25");
    expect(squircleDot.className).toContain("size-2");
    expect(squircleDot.className).toContain("ring-2");
    expect(squircleDot.className).toContain("ring-sidebar");

    const circleContainer = document.createElement("div");
    circleContainer.innerHTML = renderToStaticMarkup(
      createElement(RailUnreadDot, { corner: "circle", surface: "container" }),
    );
    const circleDot = circleContainer.firstElementChild as HTMLElement;

    expect(circleDot.dataset.corner).toBe("circle");
    expect(circleDot.dataset.surface).toBe("container");
    expect(circleDot.className).toContain("right-0.5");
    expect(circleDot.className).toContain("top-0.5");
    expect(circleDot.className).toContain("ring-card");
    expect(circleDot.className).toContain("group-hover/rail-button:translate-x-0.25");
    expect(circleDot.className).toContain("group-hover/rail-button:-translate-y-0.25");
  });
});
