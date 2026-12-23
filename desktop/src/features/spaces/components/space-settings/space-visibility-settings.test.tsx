// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SpaceSettingsState, SpaceSummary } from "@/core/types";
import { defaultSpacePermissions } from "../../model/space-settings";
import { SpaceVisibilitySettings } from "./space-visibility-settings";

const spaceBridgeMocks = vi.hoisted(() => ({
  addSpaceLocalAlias: vi.fn(),
  removeSpaceLocalAlias: vi.fn(),
  setSpaceCanonicalAlias: vi.fn(),
  setSpaceDirectoryVisibility: vi.fn(),
  setSpaceGuestAccess: vi.fn(),
  setSpaceHistoryVisibility: vi.fn(),
  setSpaceJoinRule: vi.fn(),
  fetchSpaces: vi.fn(),
}));

vi.mock("@/core/bridge/spaces", () => ({
  addSpaceLocalAlias: (...args: unknown[]) => spaceBridgeMocks.addSpaceLocalAlias(...args),
  removeSpaceLocalAlias: (...args: unknown[]) => spaceBridgeMocks.removeSpaceLocalAlias(...args),
  setSpaceCanonicalAlias: (...args: unknown[]) => spaceBridgeMocks.setSpaceCanonicalAlias(...args),
  setSpaceDirectoryVisibility: (...args: unknown[]) =>
    spaceBridgeMocks.setSpaceDirectoryVisibility(...args),
  setSpaceGuestAccess: (...args: unknown[]) => spaceBridgeMocks.setSpaceGuestAccess(...args),
  setSpaceHistoryVisibility: (...args: unknown[]) =>
    spaceBridgeMocks.setSpaceHistoryVisibility(...args),
  setSpaceJoinRule: (...args: unknown[]) => spaceBridgeMocks.setSpaceJoinRule(...args),
}));

vi.mock("@/stores/space-store", () => ({
  useSpaceStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({
      fetchSpaces: spaceBridgeMocks.fetchSpaces,
    }),
}));

describe("SpaceVisibilitySettings", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    vi.clearAllMocks();
    spaceBridgeMocks.addSpaceLocalAlias.mockResolvedValue(undefined);
    spaceBridgeMocks.removeSpaceLocalAlias.mockResolvedValue(undefined);
    spaceBridgeMocks.setSpaceCanonicalAlias.mockResolvedValue(undefined);
    spaceBridgeMocks.setSpaceDirectoryVisibility.mockResolvedValue(undefined);
    spaceBridgeMocks.setSpaceGuestAccess.mockResolvedValue(undefined);
    spaceBridgeMocks.setSpaceHistoryVisibility.mockResolvedValue(undefined);
    spaceBridgeMocks.setSpaceJoinRule.mockResolvedValue(undefined);
    spaceBridgeMocks.fetchSpaces.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("renders protocol values on all 4 rows, keeps AliasManagement and directory toggle visible for private spaces, and saves/cancels cleanly", async () => {
    const onReloadSettings = vi.fn().mockResolvedValue(undefined);
    await renderVisibility(makeSettings(), onReloadSettings);

    const controlRows = Array.from(
      container.querySelectorAll<HTMLElement>("[data-settings-control-row]"),
    ).filter((row) => {
      const labelText = row.querySelector("label")?.textContent?.trim();
      return labelText === "Join rule" || labelText === "History visibility";
    });
    expect(controlRows).toHaveLength(2);

    for (const row of controlRows) {
      const label = row.querySelector<HTMLLabelElement>("label");
      const htmlFor = label?.getAttribute("for");
      expect(htmlFor).toBeTruthy();
      const trigger = row.querySelector<HTMLButtonElement>(`#${CSS.escape(htmlFor!)}[role="combobox"]`);
      expect(trigger).not.toBeNull();
      expect(trigger?.getAttribute("aria-describedby")).toBe(`${htmlFor}-description`);
      expect(row.querySelector(`#${CSS.escape(`${htmlFor}-description`)}`)?.textContent).toContain(
        "Current protocol value:",
      );
    }

    // Both Guest access and List in space directory switches are always rendered even for Invite spaces.
    const switches = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="switch"]'));
    expect(switches).toHaveLength(2);
    for (const [switchEl, expectedLabel] of [
      [switches[0]!, "Allow guest access"],
      [switches[1]!, "List in space directory"],
    ] as const) {
      const label = container.querySelector<HTMLLabelElement>(`label[for="${CSS.escape(switchEl.id)}"]`);
      expect(label?.textContent?.trim()).toBe(expectedLabel);
      const describedBy = switchEl.getAttribute("aria-describedby");
      expect(describedBy).toBeTruthy();
      expect(container.querySelector(`#${CSS.escape(describedBy!)}`)?.textContent).toContain(
        "Current protocol value:",
      );
    }

    // AliasManagement is always rendered even for non-public spaces.
    expect(container.textContent).toContain("Aliases");
    expect(container.textContent).toContain("Manage space addresses used for sharing and discovery.");

    // Toggle guest access and cancel -> resets without calling bridge.
    await act(async () => {
      switches[0]!.click();
    });
    expect(getButton("Cancel")?.disabled).toBe(false);
    expect(getButton("Save")?.disabled).toBe(false);

    await act(async () => {
      getButton("Cancel")!.click();
    });
    expect(getButton("Cancel")?.disabled).toBe(true);
    expect(getButton("Save")?.disabled).toBe(true);

    // Toggle both switches and save -> calls only dirty setters.
    await act(async () => {
      switches[0]!.click();
      switches[1]!.click();
    });
    await act(async () => {
      getButton("Save")!.click();
    });

    await vi.waitFor(() => {
      expect(spaceBridgeMocks.setSpaceGuestAccess).toHaveBeenCalledWith(
        "client-1",
        "!space:example.org",
        "CanJoin",
      );
      expect(spaceBridgeMocks.setSpaceDirectoryVisibility).toHaveBeenCalledWith(
        "client-1",
        "!space:example.org",
        "Public",
      );
    });
    expect(spaceBridgeMocks.setSpaceJoinRule).not.toHaveBeenCalled();
    expect(spaceBridgeMocks.setSpaceHistoryVisibility).not.toHaveBeenCalled();
    expect(spaceBridgeMocks.fetchSpaces).toHaveBeenCalledWith("client-1");
    expect(onReloadSettings).toHaveBeenCalledTimes(1);
  });

  it("keeps unsupported join rules, custom history visibility, custom guest access, and unsupported directory visibility read-only", async () => {
    await renderVisibility(
      makeSettings({
        join_rule: "Restricted",
        join_rule_raw: "restricted",
        guest_access: "Custom",
        guest_access_raw: "custom_guest",
        history_visibility: "Custom",
        history_visibility_raw: "custom_history",
        directory_visibility_supported: false,
      }),
    );

    const joinRuleTrigger = getSelectTriggerByLabel("Join rule");
    const historyTrigger = getSelectTriggerByLabel("History visibility");
    expect(isControlDisabled(joinRuleTrigger)).toBe(true);
    expect(isControlDisabled(historyTrigger)).toBe(true);

    const switches = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="switch"]'));
    expect(switches).toHaveLength(2);
    expect(switches[0]!.disabled).toBe(true);
    expect(switches[1]!.disabled).toBe(true);
  });

  it("shows contextual warnings for Public + WorldReadable and Public without canonical alias", async () => {
    await renderVisibility(
      makeSettings({
        join_rule: "Public",
        join_rule_raw: "public",
        history_visibility: "WorldReadable",
        history_visibility_raw: "world_readable",
        canonical_alias: null,
      }),
    );

    expect(container.textContent).toContain(
      "Anyone who can find this space will be able to read its history.",
    );
    expect(container.textContent).toContain(
      "Public spaces are easier to share and discover when a canonical alias is set.",
    );
  });

  it("omits public warnings when canonical alias is set and history is not world readable", async () => {
    await renderVisibility(
      makeSettings({
        join_rule: "Public",
        join_rule_raw: "public",
        history_visibility: "Shared",
        history_visibility_raw: "shared",
        canonical_alias: "#community:example.org",
      }),
    );

    expect(container.textContent).not.toContain(
      "Anyone who can find this space will be able to read its history.",
    );
    expect(container.textContent).not.toContain(
      "Public spaces are easier to share and discover when a canonical alias is set.",
    );
  });

  async function renderVisibility(
    settings: SpaceSettingsState,
    onReloadSettings: () => Promise<void> = vi.fn().mockResolvedValue(undefined),
  ) {
    await act(async () => {
      root.render(
        <SpaceVisibilitySettings
          space={makeSpace()}
          settings={settings}
          onReloadSettings={onReloadSettings}
        />,
      );
    });
  }

  function getSelectTriggerByLabel(labelText: string): HTMLButtonElement | null {
    const label = Array.from(container.querySelectorAll<HTMLLabelElement>("label")).find(
      (item) => item.textContent?.trim() === labelText,
    );
    if (!label?.htmlFor) return null;
    return container.querySelector<HTMLButtonElement>(`#${CSS.escape(label.htmlFor)}`);
  }

  function isControlDisabled(element: HTMLElement | null): boolean {
    return Boolean(
      element?.hasAttribute("disabled") || element?.getAttribute("data-disabled") !== null,
    );
  }

  function getButton(label: string): HTMLButtonElement | null {
    return (
      Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
        (button) => button.textContent?.trim() === label,
      ) ?? null
    );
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
    permissions: {
      ...defaultSpacePermissions,
      can_change_visibility: true,
    },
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
