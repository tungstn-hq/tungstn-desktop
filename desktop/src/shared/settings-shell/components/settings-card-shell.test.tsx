// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SettingsCardShell } from "./settings-card-shell";
import { SettingsFieldRow } from "./settings-field-row";
import { SettingsSubsection } from "./settings-subsection";

describe("settings card content primitives", () => {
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

  it("keeps the card surface at the outer boundary", async () => {
    await act(async () => {
      root.render(
        <SettingsCardShell
          description="Manage this setting."
          icon={<span aria-hidden>?</span>}
          title="General"
        >
          <SettingsSubsection title="Profile">
            <SettingsFieldRow>Display name</SettingsFieldRow>
          </SettingsSubsection>
          <SettingsSubsection divided title="Advanced">
            <SettingsFieldRow>Room ID</SettingsFieldRow>
          </SettingsSubsection>
        </SettingsCardShell>,
      );
    });

    const card = container.querySelector<HTMLElement>("[data-settings-card-header]")
      ?.parentElement;
    const rows = Array.from(container.querySelectorAll<HTMLElement>(".bg-background\\/40"));

    expect(card?.classList.contains("bg-card")).toBe(true);
    expect(card?.querySelectorAll(".bg-card")).toHaveLength(0);
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.classList.contains("border-border/70"))).toBe(true);
    expect(container.querySelector(".border-t.border-border\\/70.pt-6")).not.toBeNull();
  });
});
