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

  it("renders canonical panel geometry by default with 4-sided border, rounded-sm, and first-line cap-height icon alignment", async () => {
    await act(async () => {
      root.render(
        <StatusPanel action={<button type="button">Retry</button>}>
          Default panel copy
        </StatusPanel>,
      );
    });

    const panel = container.querySelector<HTMLElement>("[data-slot='status-panel']");
    expect(panel).not.toBeNull();
    expect(panel?.getAttribute("role")).toBe("status");

    const tokens = panel!.className.split(/\s+/);
    expect(tokens).toContain("rounded-sm");
    expect(tokens).toContain("border");
    expect(tokens).toContain("shadow-none");
    expect(tokens).toContain("px-3.5");
    expect(tokens).toContain("py-2.5");
    expect(tokens).toContain("text-sm");
    expect(tokens).toContain("leading-5");
    expect(tokens).toContain("text-foreground");
    expect(tokens).not.toContain("border-l-3");

    const contentRow = panel?.firstElementChild as HTMLElement | null;
    expect(contentRow?.className).toContain("items-baseline");
    expect(contentRow?.className).toContain("gap-2.5");

    const iconWrapper = contentRow?.firstElementChild as HTMLElement | null;
    expect(iconWrapper?.tagName).toBe("SPAN");
    expect(iconWrapper?.getAttribute("aria-hidden")).toBe("true");
    const iconWrapperTokens = iconWrapper!.className.split(/\s+/);
    expect(iconWrapperTokens).toContain("inline-flex");
    expect(iconWrapperTokens).toContain("h-[1cap]");
    expect(iconWrapperTokens).toContain("shrink-0");
    expect(iconWrapperTokens).toContain("items-center");
    expect(iconWrapperTokens).toContain("before:h-[1cap]");
    expect(iconWrapperTokens).toContain("before:content-['']");

    const icon = iconWrapper?.querySelector("svg");
    expect(icon).not.toBeNull();
    expect(icon?.getAttribute("class")).toContain("size-4");
    expect(icon?.getAttribute("class")).toContain("shrink-0");
    expect(icon?.getAttribute("class")).toContain("text-primary");

    const actionWrapper = panel?.lastElementChild as HTMLElement | null;
    expect(actionWrapper).not.toBe(contentRow);
    const actionTokens = actionWrapper!.className.split(/\s+/);
    expect(actionTokens).toContain("flex");
    expect(actionTokens).toContain("flex-wrap");
    expect(actionTokens).toContain("items-center");
    expect(actionTokens).toContain("gap-1.5");
  });

  it("renders banner geometry with rounded-none, bottom hairline only, and merges border-b-0 overrides cleanly", async () => {
    await act(async () => {
      root.render(
        <StatusPanel layout="banner" variant="warning">
          Banner message
        </StatusPanel>,
      );
    });

    const banner = container.querySelector<HTMLElement>("[data-slot='status-panel']");
    const tokens = banner!.className.split(/\s+/);
    expect(tokens).toContain("rounded-none");
    expect(tokens).toContain("border-x-0");
    expect(tokens).toContain("border-t-0");
    expect(tokens).toContain("border-b");
    expect(tokens).toContain("px-3");
    expect(tokens).toContain("py-1.5");
    expect(tokens).toContain("text-sm");
    expect(tokens).toContain("leading-5");
    expect(tokens).not.toContain("border-l-3");
    expect(tokens).not.toContain("rounded-sm");

    await act(async () => {
      root.render(
        <StatusPanel layout="banner" variant="info" className="border-b-0">
          Card-wrapped banner
        </StatusPanel>,
      );
    });

    const mergedTokens = container
      .querySelector<HTMLElement>("[data-slot='status-panel']")!
      .className.split(/\s+/);
    expect(mergedTokens).toContain("border-b-0");
    expect(mergedTokens).not.toContain("border-b");
  });

  it("supports default and compact sizes across both panel and banner layouts", async () => {
    await act(async () => {
      root.render(
        <StatusPanel size="compact">
          Compact panel
        </StatusPanel>,
      );
    });

    const compactPanelTokens = container
      .querySelector<HTMLElement>("[data-slot='status-panel']")!
      .className.split(/\s+/);
    expect(compactPanelTokens).toContain("px-3");
    expect(compactPanelTokens).toContain("py-2");
    expect(compactPanelTokens).toContain("text-xs");
    expect(compactPanelTokens).toContain("leading-5");

    await act(async () => {
      root.render(
        <StatusPanel layout="banner" size="compact">
          Compact banner
        </StatusPanel>,
      );
    });

    const compactBannerTokens = container
      .querySelector<HTMLElement>("[data-slot='status-panel']")!
      .className.split(/\s+/);
    expect(compactBannerTokens).toContain("px-3");
    expect(compactBannerTokens).toContain("py-1.5");
    expect(compactBannerTokens).toContain("text-xs");
    expect(compactBannerTokens).toContain("leading-5");
  });

  it.each([
    {
      variant: "info" as const,
      expectedRole: "status",
      expectedContainer: ["border-border/80", "bg-muted/45", "text-foreground"],
      expectedIcon: ["text-primary"],
    },
    {
      variant: "warning" as const,
      expectedRole: "status",
      expectedContainer: [
        "border-[oklch(from_var(--color-warning)_calc(l*0.72)_c_h/0.35)]",
        "bg-warning/10",
        "text-foreground",
        "dark:border-warning/30",
        "dark:bg-warning/[0.09]",
      ],
      expectedIcon: [
        "text-[oklch(from_var(--color-warning)_calc(l*0.68)_c_h)]",
        "dark:text-warning",
      ],
    },
    {
      variant: "error" as const,
      expectedRole: "alert",
      expectedContainer: [
        "border-destructive/30",
        "bg-destructive/[0.08]",
        "text-foreground",
        "dark:border-destructive/35",
        "dark:bg-destructive/12",
      ],
      expectedIcon: [
        "text-destructive",
        "dark:text-[oklch(from_var(--color-destructive)_calc(l+0.12)_c_h)]",
      ],
    },
    {
      variant: "success" as const,
      expectedRole: "status",
      expectedContainer: [
        "border-success/30",
        "bg-success/[0.08]",
        "text-foreground",
        "dark:border-success/30",
        "dark:bg-success/10",
      ],
      expectedIcon: ["text-success"],
    },
  ])(
    "applies semantic surface, icon classes, and role for variant=$variant",
    async ({ variant, expectedRole, expectedContainer, expectedIcon }) => {
      await act(async () => {
        root.render(
          <StatusPanel
            variant={variant}
            data-slot={`custom-${variant}`}
            aria-live="polite"
            aria-atomic="true"
          >
            Status copy
          </StatusPanel>,
        );
      });

      const el = container.querySelector<HTMLElement>(`[data-slot='custom-${variant}']`);
      expect(el).not.toBeNull();
      expect(el?.getAttribute("role")).toBe(expectedRole);
      expect(el?.getAttribute("aria-live")).toBe("polite");
      expect(el?.getAttribute("aria-atomic")).toBe("true");

      const containerTokens = el!.className.split(/\s+/);
      for (const token of expectedContainer) {
        expect(containerTokens).toContain(token);
      }

      const iconClass = el?.querySelector("svg")?.getAttribute("class") ?? "";
      for (const token of expectedIcon) {
        expect(iconClass).toContain(token);
      }
    },
  );
});
