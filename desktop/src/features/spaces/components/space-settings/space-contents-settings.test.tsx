// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RoomType, type SpaceSettingsState, type SpaceSummary } from "@/core/types";
import { SettingsSurface } from "@/shared/settings-shell";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";
import { launchRoom } from "@/test/launch-fixtures";
import type { SpaceSettingsContext } from "../../context/space-settings-context";
import type { SpaceContentsControllerSnapshot } from "../../contents/controller/space-contents-controller";
import type { VisibleSpaceRoomRow } from "../../contents/model/visible-space-rows";
import { defaultSpacePermissions } from "../../model/space-settings";
import { spaceSettingsTabs } from "../../registry";
import { SpaceContentsSettings } from "./space-contents-settings";

const contentsMocks = vi.hoisted(() => ({
  addSpaceChild: vi.fn(),
  removeSpaceChild: vi.fn(),
  reset: vi.fn(),
  useSpaceContents: vi.fn(),
}));

vi.mock("@/core/bridge/spaces", () => ({
  addSpaceChild: (...args: unknown[]) => contentsMocks.addSpaceChild(...args),
  removeSpaceChild: (...args: unknown[]) => contentsMocks.removeSpaceChild(...args),
}));

vi.mock("../../contents/controller/use-space-contents", () => ({
  useSpaceContents: (...args: unknown[]) => contentsMocks.useSpaceContents(...args),
}));

vi.mock("../../management/add-space-children-dialog", () => ({
  AddSpaceChildrenDialog: ({
    directChildIds,
    open,
    onChildrenChanged,
    onOpenChange,
  }: {
    directChildIds: string[];
    open: boolean;
    onChildrenChanged: () => Promise<void>;
    onOpenChange: (open: boolean) => void;
  }) => (open ? (
    <div data-testid="add-space-children-dialog" data-child-ids={directChildIds.join(",")}>
      <button type="button" onClick={() => void onChildrenChanged()}>
        Confirm add
      </button>
      <button type="button" onClick={() => onOpenChange(false)}>
        Close add
      </button>
    </div>
  ) : null),
}));

describe("SpaceContentsSettings", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    vi.clearAllMocks();
    useRoomStore.setState({ rooms: [] });
    useSpaceStore.setState({ spaces: [] });
    contentsMocks.addSpaceChild.mockResolvedValue(undefined);
    contentsMocks.removeSpaceChild.mockResolvedValue(undefined);
    contentsMocks.reset.mockResolvedValue(undefined);
    contentsMocks.useSpaceContents.mockReturnValue({
      controller: { reset: contentsMocks.reset },
      snapshot: makeSnapshot(),
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    useRoomStore.setState({ rooms: [] });
    useSpaceStore.setState({ spaces: [] });
  });

  it("renders SettingsPanel layout with room/subspace counts without duplicating the section description", async () => {
    contentsMocks.useSpaceContents.mockReturnValue({
      controller: { reset: contentsMocks.reset },
      snapshot: makeSnapshot({
        items: [
          makeChildRow("!room-1:example.org", "General", RoomType.Default, 1),
          makeChildRow("!room-2:example.org", "Voice", RoomType.VoipRoom, 1),
          makeChildRow("!subspace-1:example.org", "Backend", RoomType.Space, 1),
          // Nested row (level 2) should not be counted in direct children.
          makeChildRow("!nested:example.org", "Nested", RoomType.Default, 2),
        ],
      }),
    });

    await renderContents(makeSettings());

    const heading = container.querySelector<HTMLElement>("[data-settings-subheading]");
    expect(heading?.textContent?.trim()).toBe("Rooms and subspaces");
    expect(container.textContent).not.toContain(
      "Review and organize the rooms advertised by this space.",
    );
    expect(container.querySelector(".bg-background\\/40")).toBeNull();

    const dlRows = Array.from(container.querySelectorAll<HTMLElement>("dl > div")).map((row) => [
      row.querySelector("dt")?.textContent?.trim(),
      row.querySelector("dd")?.textContent?.trim(),
    ]);
    expect(dlRows).toEqual([
      ["Rooms", "2"],
      ["Subspaces", "1"],
    ]);

    expect(container.textContent).toContain("General");
    expect(container.textContent).toContain("Voice");
    expect(container.textContent).toContain("Backend");
    expect(container.textContent).not.toContain("Nested");
  });

  it("renders the Contents tab description only once when mounted inside SettingsSurface", async () => {
    const contentsTab = spaceSettingsTabs.find((tab) => tab.id === "contents")!;
    const space = makeSpace();
    const context: SpaceSettingsContext = {
      close: vi.fn(),
      isLoadingKnockRequests: false,
      isLoadingSettings: false,
      knockRequests: null,
      knockRequestsError: null,
      reloadKnockRequests: async () => undefined,
      reloadRooms: async () => undefined,
      reloadSettings: async () => undefined,
      reloadSpaces: async () => undefined,
      settings: makeSettings(),
      settingsError: null,
      space,
    };

    await act(async () => {
      root.render(
        <SettingsSurface
          categoryLabel={space.display_name}
          context={context}
          defaultTabId="contents"
          onBack={vi.fn()}
          tabs={[contentsTab]}
          title="Space Settings"
        />,
      );
    });

    const description = "Review and organize the rooms advertised by this space.";
    const occurrences = (container.textContent ?? "").split(description).length - 1;
    expect(occurrences).toBe(1);
  });

  it("renders empty state and hides Add button when user lacks can_edit_children", async () => {
    contentsMocks.useSpaceContents.mockReturnValue({
      controller: { reset: contentsMocks.reset },
      snapshot: makeSnapshot({ items: [] }),
    });

    await renderContents(
      makeSettings({
        permissions: { ...defaultSpacePermissions, can_edit_children: false },
      }),
    );

    expect(container.textContent).toContain("This space does not advertise any rooms yet.");
    expect(getButton("Add room or space")).toBeNull();
  });

  it("renders error state with Retry button that resets the controller", async () => {
    contentsMocks.useSpaceContents.mockReturnValue({
      controller: { reset: contentsMocks.reset },
      snapshot: makeSnapshot({
        items: [],
        rootError: {
          kind: "Network",
          message: "Failed to load hierarchy",
          retryable: true,
        },
      }),
    });

    await renderContents(makeSettings());

    expect(container.textContent).toContain("Failed to load hierarchy");
    const retryBtn = getButton("Retry");
    expect(retryBtn).not.toBeNull();

    await act(async () => {
      retryBtn!.click();
    });
    expect(contentsMocks.reset).toHaveBeenCalledWith("!space:example.org");
  });

  it("supports Add and Remove child flows when can_edit_children is true", async () => {
    contentsMocks.useSpaceContents.mockReturnValue({
      controller: { reset: contentsMocks.reset },
      snapshot: makeSnapshot({
        items: [makeChildRow("!room-1:example.org", "General", RoomType.Default, 1)],
      }),
    });

    await renderContents(makeSettings());

    // Add flow
    const addBtn = getButton("Add room or space");
    expect(addBtn).not.toBeNull();
    await act(async () => {
      addBtn!.click();
    });

    const addDialog = container.querySelector('[data-testid="add-space-children-dialog"]');
    expect(addDialog).not.toBeNull();
    expect(addDialog?.getAttribute("data-child-ids")).toBe("!room-1:example.org");

    await act(async () => {
      getButton("Confirm add")!.click();
    });
    expect(contentsMocks.reset).toHaveBeenCalledWith("!space:example.org");

    await act(async () => {
      getButton("Close add")!.click();
    });

    // Remove flow
    contentsMocks.reset.mockClear();
    const removeRowBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Remove from space"]',
    );
    expect(removeRowBtn).not.toBeNull();
    await act(async () => {
      removeRowBtn!.click();
    });

    expect(document.body.textContent).toContain("Remove from space");
    const confirmRemoveBtn = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>("button"),
    ).find((button) => button.textContent?.trim() === "Remove");
    expect(confirmRemoveBtn).toBeDefined();

    await act(async () => {
      confirmRemoveBtn!.click();
    });

    await vi.waitFor(() => {
      expect(contentsMocks.removeSpaceChild).toHaveBeenCalledWith(
        "client-1",
        "!space:example.org",
        "!room-1:example.org",
      );
    });
    expect(contentsMocks.reset).toHaveBeenCalledWith("!space:example.org");
  });

  it("marks replaced space children and updates links to joined replacements", async () => {
    useRoomStore.setState({
      rooms: [
        launchRoom({
          client_id: "client-1",
          room_id: "!old-voice:example.org",
          display_name: "De Stinkhoek",
          room_type: RoomType.VoipRoom,
          upgrade: {
            predecessor_room_id: null,
            successor_room_id: "!new-voice-v12",
            successor_reason: "Upgraded to v12",
          },
        }),
        launchRoom({
          client_id: "client-1",
          room_id: "!new-voice-v12",
          display_name: "De Stinkhoek",
          room_type: RoomType.VoipRoom,
          upgrade: {
            predecessor_room_id: "!old-voice:example.org",
            successor_room_id: null,
            successor_reason: null,
          },
        }),
      ],
    });
    contentsMocks.useSpaceContents.mockReturnValue({
      controller: { reset: contentsMocks.reset },
      snapshot: makeSnapshot({
        items: [makeChildRow("!old-voice:example.org", "De Stinkhoek", RoomType.VoipRoom, 1)],
      }),
    });

    await renderContents(makeSettings());

    expect(container.textContent).toContain("Replaced");
    expect(container.textContent).toContain("Replaced by De Stinkhoek");

    const updateLinkBtn = getButton("Update link");
    expect(updateLinkBtn).not.toBeNull();

    await act(async () => {
      updateLinkBtn!.click();
    });

    await vi.waitFor(() => {
      expect(contentsMocks.addSpaceChild).toHaveBeenCalledWith(
        "client-1",
        "!space:example.org",
        "!new-voice-v12",
      );
      expect(contentsMocks.removeSpaceChild).toHaveBeenCalledWith(
        "client-1",
        "!space:example.org",
        "!old-voice:example.org",
      );
    });
    expect(contentsMocks.reset).toHaveBeenCalledWith("!space:example.org");
  });

  async function renderContents(settings: SpaceSettingsState | null) {
    await act(async () => {
      root.render(
        <SpaceContentsSettings
          space={makeSpace()}
          settings={settings}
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
      can_edit_children: true,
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

function makeSnapshot(
  overrides: Partial<SpaceContentsControllerSnapshot> = {},
): SpaceContentsControllerSnapshot {
  return {
    clientId: "client-1",
    rootSpaceId: "!space:example.org",
    root: null,
    rootLoading: false,
    rootError: null,
    items: [],
    focusedRowKey: null,
    ...overrides,
  };
}

function makeChildRow(
  roomId: string,
  displayName: string,
  roomType: RoomType,
  level: number,
): VisibleSpaceRoomRow {
  return {
    kind: "room",
    key: `!space:example.org/${roomId}`,
    parentSpaceId: "!space:example.org",
    path: ["!space:example.org", roomId],
    level,
    expanded: false,
    expandable: roomType === RoomType.Space,
    repeatedAncestor: false,
    depthLimited: false,
    room: {
      room_id: roomId,
      display_name: displayName,
      name: displayName,
      topic: null,
      avatar_url: null,
      canonical_alias: null,
      room_type: roomType,
      join_rule: "Invite",
      membership: "Joined",
      num_joined_members: 3,
      children_count: 0,
      suggested: false,
      guest_can_join: false,
      world_readable: false,
      is_direct: false,
      allowed_room_ids: [],
      via: [],
    },
  };
}
