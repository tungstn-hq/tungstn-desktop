// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StatusPanel } from "./status-panel";

describe("StatusPanel", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it("constrains grid columns below sm and wraps long unbroken strings", async () => {
    await act(async () => {
      root.render(
        <StatusPanel variant="error">
          https://example.invalid/super-long-unbroken-error-token
        </StatusPanel>,
      );
    });

    const alert = container.querySelector<HTMLElement>("[role='alert']");
    expect(alert?.className).toContain("grid-cols-[minmax(0,1fr)]");
    expect(alert?.className).toContain("sm:grid-cols-[minmax(0,1fr)_auto]");

    const textWrapper = alert?.querySelector<HTMLElement>(".wrap-anywhere");
    expect(textWrapper).not.toBeNull();
    expect(textWrapper?.className).toContain("min-w-0");
    expect(textWrapper?.textContent).toContain("super-long-unbroken-error-token");
  });
});
