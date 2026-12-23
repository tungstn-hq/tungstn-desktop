// @vitest-environment happy-dom

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { TitleBar } from "./title-bar";

describe("TitleBar", () => {
  it("uses symmetric outer grid tracks so toggling right actions cannot shift the centered title", () => {
    const container = document.createElement("div");
    container.innerHTML = renderToStaticMarkup(
      createElement(TitleBar, {
        leading: createElement("div", null, "Back"),
        actions: createElement("div", null, "Search"),
      }),
    );

    const bar = container.querySelector<HTMLElement>("[data-slot='title-bar']");
    const title = container.querySelector<HTMLElement>("[data-slot='title-bar-title']");
    expect(bar?.className).toContain("grid");
    expect(bar?.className).toContain("grid-cols-[1fr_minmax(0,auto)_1fr]");
    expect(bar?.children.length).toBe(3);
    expect(title?.textContent).toBe("Friends & Direct Messages");
  });

  it("aligns the leading navigation controls container to the siderail width on non-Apple platforms", () => {
    const container = document.createElement("div");
    container.innerHTML = renderToStaticMarkup(
      createElement(TitleBar, {
        leading: createElement("div", null, "Back"),
      }),
    );

    const leading = container.querySelector<HTMLElement>("[data-slot='title-bar-leading']");
    expect(leading).not.toBeNull();
    expect(leading?.className).toContain("w-17.5");
    expect(leading?.className).toContain("justify-center");
    expect(leading?.className).not.toContain("px-2");
  });

  it("keeps the traffic-light reserve and horizontal padding on macOS", () => {
    const platformDescriptor = Object.getOwnPropertyDescriptor(navigator, "platform");
    Object.defineProperty(navigator, "platform", {
      configurable: true,
      value: "MacIntel",
    });
    try {
      const container = document.createElement("div");
      container.innerHTML = renderToStaticMarkup(
        createElement(TitleBar, {
          leading: createElement("div", null, "Back"),
        }),
      );

      const leading = container.querySelector<HTMLElement>("[data-slot='title-bar-leading']");
      expect(leading).not.toBeNull();
      expect(leading?.className).toContain("px-2");
      expect(leading?.className).not.toContain("w-17.5");
    } finally {
      if (platformDescriptor) {
        Object.defineProperty(navigator, "platform", platformDescriptor);
      } else {
        Object.defineProperty(navigator, "platform", {
          configurable: true,
          value: "",
        });
      }
    }
  });
});
