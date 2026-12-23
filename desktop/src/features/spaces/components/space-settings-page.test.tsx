// @vitest-environment happy-dom

import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SpaceSettingsState, SpaceSummary } from "@/core/types";
import { defaultSpacePermissions } from "../model/space-settings";
import { SpaceSettingsPage } from "./space-settings-page";

const spaceBridgeMocks = vi.hoisted(() => ({
  getSpaceSettings: vi.fn(),
}));

vi.mock("@/core/bridge/spaces", async () => {
  const actual = await vi.importActual<typeof import("@/core/bridge/spaces")>(
    "@/core/bridge/spaces",
  );
  return {
    ...actual,
    getSpaceSettings: () => spaceBridgeMocks.getSpaceSettings(),
  };
});

vi.mock("./space-settings/space-general-settings", () => ({
  SpaceGeneralSettings: () => <div data-testid="space-general-panel">Space general panel</div>,
}));

vi.mock("./space-settings/space-visibility-settings", () => ({
  SpaceVisibilitySettings: () => <div data-testid="space-access-panel">Space access panel</div>,
}));

vi.mock("./space-settings/space-contents-settings", () => ({
  SpaceContentsSettings: () => <div data-testid="space-contents-panel">Space contents panel</div>,
}));

vi.mock("./space-settings/space-advanced-settings", () => ({
  SpaceAdvancedSettings: () => <div data-testid="space-advanced-panel">Space advanced panel</div>,
}));

vi.mock("../tabs/soundboard/space-soundboard-settings-tab", () => ({
  SpaceSoundboardSettingsTab: () => <div data-testid="space-soundboard-panel">Space soundboard panel</div>,
}));

describe("SpaceSettingsPage", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    spaceBridgeMocks.getSpaceSettings.mockReset();
    spaceBridgeMocks.getSpaceSettings.mockResolvedValue(makeSettings());
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it("renders space settings as continuous sections with sidebar scrolling", async () => {
    await act(async () => {
      root.render(createElement(SpaceSettingsPage, { space: makeSpace(), onClose: vi.fn() }));
    });

    expect(getButton("General")).not.toBeNull();
    expect(getButton("Access")).not.toBeNull();
    expect(getButton("Contents")).not.toBeNull();
    expect(getButton("Soundboard")).not.toBeNull();
    expect(getButton("Members")).not.toBeNull();
    expect(getButton("Roles")).not.toBeNull();
    expect(getButton("Advanced")).not.toBeNull();
    expect(container.textContent).toContain("Space general panel");
    const sidebarHeader = container.querySelector<HTMLElement>(
      "[data-settings-sidebar-header]",
    );
    const sidebarCategory = container.querySelector<HTMLElement>(
      "[data-settings-sidebar-category]",
    );
    expect(sidebarHeader?.classList.contains("h-14")).toBe(true);
    expect(sidebarHeader?.textContent).toContain("Space Settings");
    expect(sidebarHeader?.textContent).not.toContain("Space name");
    expect(sidebarCategory?.textContent).toBe("Space name");
    expect(
      container.querySelector("[data-settings-sidebar-category-details]")?.textContent,
    ).toContain("!space:example.org");
    const layout = container.querySelector<HTMLElement>("[data-settings-layout]");
    const main = container.querySelector<HTMLElement>("[data-settings-main]");
    const scroller = container.querySelector<HTMLElement>("[data-scroll-container]");
    expect(layout?.classList.contains("overflow-hidden")).toBe(true);
    expect(layout?.classList.contains("h-full")).toBe(true);
    expect(layout?.classList.contains("h-screen")).toBe(false);
    expect(main?.classList.contains("overflow-hidden")).toBe(true);
    expect(scroller?.classList.contains("overflow-y-auto")).toBe(true);
    expect(scroller?.classList.contains("h-full")).toBe(true);
    expect(getSectionHeader("general")?.classList.contains("sticky")).toBe(true);
    expect(getSectionHeader("general")?.classList.contains("top-0")).toBe(true);
    expect(
      getSectionHeader("general")?.firstElementChild?.classList.contains("max-w-6xl"),
    ).toBe(true);
    expect(
      getSectionHeader("general")?.firstElementChild?.classList.contains("w-full"),
    ).toBe(true);
    expect(
      getSectionContent("general")?.classList.contains("max-w-6xl"),
    ).toBe(true);
    expect(getSectionHeader("general")?.textContent).toContain("General");
    expect(getSectionContent("general")?.firstElementChild?.textContent).toBe("Space general panel");
    expect(container.textContent).toContain("Space contents panel");
    expect(
      Array.from(container.querySelectorAll<HTMLElement>("[data-settings-section-id]")).map(
        (section) => section.dataset.settingsSectionId,
      ),
    ).toEqual(["general", "visibility", "contents", "soundboard", "members", "roles", "advanced"]);

    const scrollTo = vi.fn();
    if (scroller) {
      const sections = Array.from(
        scroller.querySelectorAll<HTMLElement>("[data-settings-section-id]"),
      );
      const positions = Object.fromEntries(
        sections.map((section, index) => [section.dataset.settingsSectionId ?? "", index * 600]),
      );
      Object.defineProperties(scroller, {
        clientHeight: { configurable: true, value: 600 },
        scrollHeight: { configurable: true, value: sections.length * 600 },
        scrollTo: { configurable: true, value: scrollTo },
      });
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
        if (this === scroller) {
          return new DOMRect(0, 40, 800, 600);
        }
        if (this.dataset.settingsSectionId) {
          const top = (positions[this.dataset.settingsSectionId] ?? 0) - scroller.scrollTop;
          return new DOMRect(0, 40 + top, 800, 600);
        }
        return new DOMRect(0, 40, 800, 600);
      });
    }

    await act(async () => {
      getButton("Contents")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await vi.waitFor(() => {
        expect(scrollTo).toHaveBeenLastCalledWith({ behavior: "instant", top: 1_200 });
      });
    });

    expect(container.textContent).toContain("Space general panel");
    expect(getSectionHeader("general")).not.toBeNull();
    expect(getSectionHeader("contents")?.textContent).toContain("Contents");
    expect(getSectionDescription("contents")?.textContent).toContain(
      "Review and organize the rooms advertised by this space.",
    );
    expect(getButton("Contents")?.getAttribute("aria-current")).toBe("page");
    expect(scrollTo.mock.calls.length).toBeGreaterThan(1);
  });

  function getButton(label: string): HTMLButtonElement | null {
    return (
      Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
        (button) => button.textContent?.trim() === label,
      ) ?? null
    );
  }

  function getSectionDescription(sectionId: string): HTMLElement | null {
    return container.querySelector(`[data-settings-section-description="${sectionId}"]`);
  }

  function getSectionHeader(sectionId: string): HTMLElement | null {
    return container.querySelector(`[data-settings-section-header="${sectionId}"]`);
  }

  function getSectionContent(sectionId: string): HTMLElement | null {
    return container.querySelector(`[data-settings-section-content="${sectionId}"]`);
  }

});

function makeSpace(overrides: Partial<SpaceSummary> = {}): SpaceSummary {
  return {
    client_id: "client-1",
    space_id: "!space:example.org",
    display_name: "Space name",
    order: null,
    avatar_url: null,
    banner_url: null,
    topic: null,
    permalink: null,
    room_version: "10",
    upgrade: {
      predecessor_room_id: null,
      successor_reason: null,
      successor_room_id: null,
    },
    membership: "Joined",
    ...overrides,
  };
}

function makeSettings(overrides: Partial<SpaceSettingsState> = {}): SpaceSettingsState {
  return {
    permissions: defaultSpacePermissions,
    join_rule: "Invite",
    join_rule_raw: "invite",
    guest_access: "Forbidden",
    guest_access_raw: "forbidden",
    history_visibility: "Shared",
    history_visibility_raw: "shared",
    canonical_alias: null,
    alt_aliases: [],
    permalink: null,
    directory_visibility: "Private",
    directory_visibility_raw: "private",
    directory_visibility_supported: true,
    can_change_directory_visibility: true,
    room_version: "10",
    room_type: "m.space",
    upgrade: {
      predecessor_room_id: null,
      successor_reason: null,
      successor_room_id: null,
    },
    member_count: 1,
    ...overrides,
  };
}
