// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SettingsPanel, SettingsPanelHeading } from "./settings-panel";
import { SettingsSubsection } from "./settings-subsection";

describe("SettingsPanel and SettingsSubsection separators", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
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

  it("renders the bottom separator beneath the heading and optional action while preserving subheading markup", async () => {
    await act(async () => {
      root.render(
        <SettingsPanel
          className="[&_button]:whitespace-normal"
          heading={(
            <SettingsPanelHeading
              title="Notifications"
              description="Configure room alerts."
            />
          )}
          action={<button type="button">Reset</button>}
        >
          <p>Panel body</p>
        </SettingsPanel>,
      );
    });

    const panel = container.querySelector<HTMLElement>("section");
    const headerRow = panel?.firstElementChild as HTMLElement | null;
    const heading = container.querySelector<HTMLElement>("h3[data-settings-subheading]");
    const actionButton = container.querySelector<HTMLButtonElement>("button");

    expect(panel?.classList.contains("min-w-0")).toBe(true);
    expect(panel?.classList.contains("space-y-3")).toBe(true);
    expect(panel?.classList.contains("[&_button]:whitespace-normal")).toBe(true);
    expect(headerRow?.classList.contains("border-b")).toBe(true);
    expect(headerRow?.classList.contains("border-border/70")).toBe(true);
    expect(headerRow?.classList.contains("pb-3")).toBe(true);
    expect(heading?.textContent).toBe("Notifications");
    expect(headerRow?.contains(heading ?? null)).toBe(true);
    expect(headerRow?.contains(actionButton ?? null)).toBe(true);
  });

  it("leaves SettingsSubsection headers free of bottom borders", async () => {
    await act(async () => {
      root.render(
        <>
          <SettingsSubsection title="Profile" description="Basic details">
            <p>Profile content</p>
          </SettingsSubsection>
          <SettingsSubsection divided title="Advanced" description="Extra controls">
            <p>Advanced content</p>
          </SettingsSubsection>
        </>,
      );
    });

    const sections = Array.from(container.querySelectorAll<HTMLElement>("section"));
    expect(sections).toHaveLength(2);
    expect(sections[0]?.classList.contains("border-t")).toBe(false);
    expect(sections[1]?.classList.contains("border-t")).toBe(true);
    expect(sections[1]?.classList.contains("border-border/70")).toBe(true);
    expect(sections[1]?.classList.contains("pt-6")).toBe(true);

    for (const section of sections) {
      const headerRow = section.firstElementChild as HTMLElement | null;
      expect(headerRow?.classList.contains("border-b")).toBe(false);
    }
  });
});
