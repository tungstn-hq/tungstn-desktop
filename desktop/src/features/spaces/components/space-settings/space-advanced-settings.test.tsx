// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RoomVersionsCapability, SpaceSettingsState, SpaceSummary } from "@/core/types";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";
import { defaultSpacePermissions } from "../../model/space-settings";
import { SpaceAdvancedSettings } from "./space-advanced-settings";

const roomBridgeMocks = vi.hoisted(() => ({
  getRoomVersionsCapability: vi.fn(),
  upgradeRoom: vi.fn(),
}));

vi.mock("@/core/bridge/rooms", () => ({
  getRoomVersionsCapability: (...args: unknown[]) =>
    roomBridgeMocks.getRoomVersionsCapability(...args),
  upgradeRoom: (...args: unknown[]) => roomBridgeMocks.upgradeRoom(...args),
}));

describe("SpaceAdvancedSettings", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    vi.clearAllMocks();
    roomBridgeMocks.getRoomVersionsCapability.mockResolvedValue(makeCapability());
    roomBridgeMocks.upgradeRoom.mockResolvedValue("!new-space:example.org");
    useSpaceStore.setState({ spaces: [], activeSpaceId: null, activeMetaSpace: null });
    useRoomStore.setState({ activeRoomId: null });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it("renders Space version, Upgrade, Upgrade history, borderless protocol facts with copy buttons, and permissions using SettingsPanel", async () => {
    const previousSpace = makeSpace({ space_id: "!old-space:example.org" });
    useSpaceStore.setState({ spaces: [previousSpace] });

    const close = vi.fn();
    const clipboardWrite = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: clipboardWrite },
    });

    await renderAdvanced({
      close,
      space: makeSpace({
        room_version: "10",
        upgrade: {
          predecessor_room_id: "!old-space:example.org",
          successor_room_id: null,
          successor_reason: null,
        },
      }),
      settings: makeSettings({
        room_version: "10",
        canonical_alias: "#eng:example.org",
        alt_aliases: ["#engineering:example.org"],
        permalink: "https://matrix.to/#/%23eng:example.org",
        upgrade: {
          predecessor_room_id: "!old-space:example.org",
          successor_room_id: null,
          successor_reason: null,
        },
      }),
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Homeserver default");
      expect(container.textContent).toContain("11 · Stable");
    });

    // All panels use SettingsPanel headings; no legacy SettingsFieldRow boxes (bg-background/40).
    const headings = Array.from(container.querySelectorAll<HTMLElement>("[data-settings-subheading]")).map(
      (el) => el.textContent?.trim(),
    );
    expect(headings).toEqual([
      "Room version",
      "Upgrade",
      "Upgrade history",
      "Identifiers and protocol state",
      "Your permissions",
    ]);
    expect(container.querySelector(".bg-background\\/40")).toBeNull();

    // Space version panel displays current version, default, count, and stability chips (capped at 8).
    expect(container.textContent).toContain("Current: 10");
    expect(container.textContent).toContain("Available versions");
    expect(container.textContent).toContain("10 · Stable");

    // Upgrade history opens predecessor space.
    expect(container.textContent).toContain("Replaces !old-space:example.org");
    const openBtn = getButton("Open");
    expect(openBtn?.disabled).toBe(false);
    await act(async () => {
      openBtn!.click();
    });
    expect(useSpaceStore.getState().activeSpaceId).toBe("!old-space:example.org");
    expect(close).toHaveBeenCalledTimes(1);

    // Borderless <dl> facts include copy buttons on Full address and Space ID.
    const copyAddress = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Copy Full address"]',
    );
    const copySpaceId = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Copy Space ID"]',
    );
    expect(copyAddress).not.toBeNull();
    expect(copySpaceId).not.toBeNull();
    await act(async () => {
      copySpaceId!.click();
    });
    expect(clipboardWrite).toHaveBeenCalledWith("!space:example.org");

    // Permissions panel uses "Upgrade space" instead of "Upgrade room".
    expect(container.textContent).toContain("Upgrade space");
    expect(container.textContent).not.toContain("Upgrade room");
  });

  it("caps version stability chips to 8 entries and upgrades when permitted", async () => {
    roomBridgeMocks.getRoomVersionsCapability.mockResolvedValue({
      default_version: "11",
      available: Array.from({ length: 10 }, (_, idx) => ({
        version: String(idx + 2),
        stability: idx === 0 ? "Unstable" : "Stable",
      })),
    });

    const reloadSettings = vi.fn().mockResolvedValue(undefined);
    const reloadSpaces = vi.fn().mockResolvedValue(undefined);

    await renderAdvanced({
      reloadSettings,
      reloadSpaces,
      space: makeSpace({ room_version: "2" }),
      settings: makeSettings({ room_version: "2" }),
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Upgrade recommended");
    });

    // Only first 8 versions (2..9) render as chips; 10 and 11 are sliced off.
    expect(container.textContent).toContain("2 · Unstable");
    expect(container.textContent).toContain("9 · Stable");
    expect(container.textContent).not.toContain("10 · Stable");

    await act(async () => {
      getButton("Upgrade space")!.click();
    });

    await vi.waitFor(() => {
      expect(roomBridgeMocks.upgradeRoom).toHaveBeenCalledWith(
        "client-1",
        "!space:example.org",
        "11",
      );
    });
    expect(reloadSettings).toHaveBeenCalledTimes(1);
    expect(reloadSpaces).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("Replacement space created: !new-space:example.org");
  });

  it("disables upgrade when permission is missing", async () => {
    await renderAdvanced({
      settings: makeSettings({
        permissions: {
          ...defaultSpacePermissions,
          can_upgrade_room: false,
        },
      }),
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("You do not have permission to upgrade this space.");
    });
    expect(getButton("Upgrade space")?.disabled).toBe(true);
  });

  async function renderAdvanced(overrides: {
    close?: () => void;
    reloadSettings?: () => Promise<void>;
    reloadSpaces?: () => Promise<void>;
    space?: SpaceSummary;
    settings?: SpaceSettingsState | null;
  } = {}) {
    await act(async () => {
      root.render(
        <SpaceAdvancedSettings
          close={overrides.close ?? vi.fn()}
          reloadSettings={overrides.reloadSettings ?? vi.fn().mockResolvedValue(undefined)}
          reloadSpaces={overrides.reloadSpaces ?? vi.fn().mockResolvedValue(undefined)}
          space={overrides.space ?? makeSpace()}
          settings={overrides.settings !== undefined ? overrides.settings : makeSettings()}
        />,
      );
    });
  }

  function getButton(label: string): HTMLButtonElement | null {
    return (
      Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
        (button) => button.textContent?.trim() === label,
      ) ?? null
    );
  }
});

function makeCapability(): RoomVersionsCapability {
  return {
    default_version: "11",
    available: [
      { version: "10", stability: "Stable" },
      { version: "11", stability: "Stable" },
    ],
  };
}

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
      can_upgrade_room: true,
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
