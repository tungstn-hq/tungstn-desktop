// @vitest-environment happy-dom

import { type CSSProperties, createElement, type ReactElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MemberPresence,
  MemberRole,
  type AppEvent,
  type MemberInfo,
  type RoomPowerLevelState,
  type RoomPowerLevelTags,
} from "@/core/types";
import { UserInfoPopoverProvider } from "@/features/user-info-popover";
import { fetchRoomPermissions, resetRoomPermissionsCache } from "@/features/permissions";
import { resetRoomPowerLevelTagsCache } from "@/features/room-members";
import { avatarCache, avatarCacheUrl } from "@/shared/avatar-cache";
import { AvatarMotionPolicyProvider } from "@/components/avatar-motion";
import { useClientStore } from "@/stores/client-store";
import { usePresenceStore } from "@/stores/presence-store";
import { MemberList } from "./member-list";

const subscribers = vi.hoisted(() => new Set<(event: AppEvent) => void>());

vi.mock("@/core/bridge/events", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/core/bridge/events")>(),
  onCoreEvent: (listener: (event: AppEvent) => void) => {
    subscribers.add(listener);
    return () => subscribers.delete(listener);
  },
}));

const bridgeMocks = vi.hoisted(() => ({
  getMyProfile: vi.fn(),
  getRoomMembers: vi.fn(),
  getRoomPowerLevels: vi.fn(),
  getRoomPowerLevelTags: vi.fn(),
  getRoomPermissions: vi.fn(),
  createDirectMessage: vi.fn(),
  setRoomUserPowerLevel: vi.fn(),
  writeClipboardText: vi.fn(),
}));

vi.mock("@/core/bridge/profile", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/core/bridge/profile")>(),
  getMyProfile: (clientId?: string | null) => bridgeMocks.getMyProfile(clientId),
}));

vi.mock("@/core/bridge/rooms", () => ({
  createDirectMessage: (clientId: string, userId: string) =>
    bridgeMocks.createDirectMessage(clientId, userId),
  getRoomMembers: (clientId: string, roomId: string) =>
    bridgeMocks.getRoomMembers(clientId, roomId),
  getRoomPowerLevels: (clientId: string, roomId: string) =>
    bridgeMocks.getRoomPowerLevels(clientId, roomId),
  getRoomPowerLevelTags: (clientId: string, roomId: string) =>
    bridgeMocks.getRoomPowerLevelTags(clientId, roomId),
  getRoomPermissions: (clientId: string, roomId: string) =>
    bridgeMocks.getRoomPermissions(clientId, roomId),
  setRoomUserPowerLevel: (
    clientId: string,
    roomId: string,
    userId: string,
    powerLevel?: number | null,
  ) => bridgeMocks.setRoomUserPowerLevel(clientId, roomId, userId, powerLevel),
}));

vi.mock("@/lib/clipboard", () => ({
  writeClipboardText: (text: string) => bridgeMocks.writeClipboardText(text),
}));

vi.mock("virtua", () => ({
  VList: ({
    children,
    className,
    data,
    style,
    ...props
  }: {
    children: (item: unknown, index: number) => ReactElement;
    className?: string;
    data?: ArrayLike<unknown>;
    style?: CSSProperties;
    role?: string;
    "aria-label"?: string;
  }) =>
    createElement(
      "div",
      {
        className,
        role: props.role,
        style,
        "aria-label": props["aria-label"],
        "data-testid": "member-list-viewport",
      },
      Array.from(data ?? []).map((item, index) =>
        createElement("div", { key: (item as { key?: string })?.key ?? index }, children(item, index)),
      ),
    ),
}));

function member(overrides: Partial<MemberInfo>): MemberInfo {
  return {
    user_id: "@alice:example.com",
    display_name: "Alice",
    avatar_url: null,
    role: MemberRole.Member,
    presence: MemberPresence.Online,
    power_level: 0,
    is_creator: false,
    ...overrides,
  };
}

function powerLevels(overrides: Partial<RoomPowerLevelState> = {}): RoomPowerLevelState {
  return {
    defaults: {
      users_default: 0,
      events_default: 0,
      state_default: 50,
      invite: 0,
      kick: 50,
      ban: 50,
      redact: 50,
      notifications_room: 50,
    },
    events: [],
    users: [],
    current_user_id: "@alice:example.com",
    current_user_power_level: 100,
    creator_user_ids: [],
    current_user_is_creator: false,
    can_edit: true,
    ...overrides,
  };
}

function emptyTags(overrides: Partial<RoomPowerLevelTags> = {}): RoomPowerLevelTags {
  return {
    source: "None",
    tags: [],
    can_edit: true,
    ...overrides,
  };
}

function renderMemberList(
  root: Root,
  autoplayGifs = false,
  density: "default" | "compact" = "compact",
  roomId = "!room:example.com",
) {
  root.render(
    createElement(
      AvatarMotionPolicyProvider,
      {
        autoplayGifs,
        windowActive: true,
        children: createElement(
          UserInfoPopoverProvider,
          {
            children: createElement(MemberList, {
              clientId: "client-1",
              roomId,
              density,
            }),
          },
        ),
      },
    ),
  );
}

describe("MemberList", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    subscribers.clear();
    bridgeMocks.getMyProfile.mockReset();
    bridgeMocks.getRoomMembers.mockReset();
    bridgeMocks.getRoomPowerLevels.mockReset();
    bridgeMocks.getRoomPowerLevelTags.mockReset();
    bridgeMocks.getRoomPermissions.mockReset();
    bridgeMocks.createDirectMessage.mockReset();
    bridgeMocks.setRoomUserPowerLevel.mockReset();
    bridgeMocks.writeClipboardText.mockReset();
    bridgeMocks.getMyProfile.mockResolvedValue({ user_id: "@alice:example.com" });
    bridgeMocks.getRoomPowerLevels.mockResolvedValue(powerLevels());
    bridgeMocks.getRoomPowerLevelTags.mockResolvedValue(emptyTags());
    bridgeMocks.getRoomPermissions.mockResolvedValue({
      can_send_message: true,
      can_edit_name: false,
      can_edit_avatar: false,
      can_edit_topic: false,
      can_kick: false,
      can_ban: false,
      can_invite: false,
      can_change_roles: false,
      can_enable_e2ee: false,
      can_change_visibility: false,
      can_redact_others: false,
      can_edit_emoticons: false,
      can_edit_children: false,
      can_upgrade_room: false,
    });
    bridgeMocks.setRoomUserPowerLevel.mockResolvedValue(undefined);
    bridgeMocks.createDirectMessage.mockResolvedValue("!dm:example.com");
    bridgeMocks.writeClipboardText.mockResolvedValue(undefined);
    resetRoomPermissionsCache();
    resetRoomPowerLevelTagsCache();
    usePresenceStore.getState().reset();
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    resetRoomPermissionsCache();
    resetRoomPowerLevelTagsCache();
    usePresenceStore.getState().reset();
    vi.useRealTimers();
  });

  it("gives the compact virtualized viewport an explicit height including level category headers", async () => {
    bridgeMocks.getRoomMembers.mockResolvedValue([
      member({ user_id: "@alice:example.com", display_name: "Alice" }),
      member({ user_id: "@bob:example.com", display_name: "Bob" }),
    ]);

    await act(async () => {
      renderMemberList(root);
    });
    await settle();

    const viewport = container.querySelector<HTMLElement>("[data-testid='member-list-viewport']");
    expect(viewport).not.toBeNull();
    // 1 category header ("Member — 2") + 2 members = 3 rows * 30px + 12px padding = 102px
    expect(viewport?.style.height).toBe("102px");
    expect(viewport?.className).toContain("max-h-[calc(var(--panel-size,34vh)-3.75rem)]");
    expect(container.querySelector<HTMLInputElement>('input[role="searchbox"][aria-label="Search members"]')).not.toBeNull();
    expect(container.textContent).toContain("Member— 2");
    expect(container.textContent).toContain("Alice");
    expect(container.textContent).toContain("Bob");
    const rows = Array.from(container.querySelectorAll<HTMLElement>("[data-slot='member-list-row']"));
    expect(rows).toHaveLength(3);
    expect(rows[0]?.className).toContain("pb-1");
    expect(rows[1]?.className).toContain("pb-1");
    expect(rows[2]?.className).not.toContain("pb-1");
  });

  it("renders custom tag names, icons, colours, creator section, and untagged fallback levels", async () => {
    bridgeMocks.getRoomMembers.mockResolvedValue([
      member({ user_id: "@founder:example.com", display_name: "Founder", role: MemberRole.Administrator, power_level: null, is_creator: true }),
      member({ user_id: "@alice:example.com", display_name: "Alice", role: MemberRole.Administrator, power_level: 100 }),
      member({ user_id: "@bob:example.com", display_name: "Bob", role: MemberRole.Moderator, power_level: 75 }),
      member({ user_id: "@carol:example.com", display_name: "Carol", role: MemberRole.Member, power_level: 25 }),
      member({ user_id: "@dave:example.com", display_name: "Dave", role: MemberRole.Member, power_level: 10 }),
    ]);
    bridgeMocks.getRoomPowerLevels.mockResolvedValue(powerLevels({
      creator_user_ids: ["@founder:example.com"],
      users: [
        { user_id: "@alice:example.com", display_name: "Alice", avatar_url: null, power_level: 100, can_edit: false },
        { user_id: "@bob:example.com", display_name: "Bob", avatar_url: null, power_level: 75, can_edit: true },
        { user_id: "@carol:example.com", display_name: "Carol", avatar_url: null, power_level: 25, can_edit: true },
        { user_id: "@dave:example.com", display_name: "Dave", avatar_url: null, power_level: 10, can_edit: true },
      ],
    }));
    bridgeMocks.getRoomPowerLevelTags.mockResolvedValue({
      source: "Cinny",
      can_edit: true,
      tags: [
        {
          level: 100,
          name: "Captain",
          color: "#e5484d",
          icon: { kind: "image", mxc: "mxc://example.com/captain", width: 16, height: 16, mimetype: "image/png" },
        },
        { level: 50, name: "Officer", color: "#30a46c", icon: null },
        { level: 25, name: "Helper", color: null, icon: { kind: "emoji", value: "🛠️" } },
      ],
    });

    await act(async () => {
      renderMemberList(root, false, "default");
    });
    await settle();

    const headers = Array.from(container.querySelectorAll<HTMLElement>("[data-slot='member-level-header']"))
      .map((el) => el.textContent);
    expect(headers).toEqual([
      "Creator— 1",
      "Captain— 1",
      "Officer— 1",
      "🛠️Helper— 1",
      "Level 10— 1",
    ]);

    const imageIcon = container.querySelector<HTMLImageElement>("[data-slot='power-level-tag-icon'][data-icon-kind='image']");
    expect(imageIcon?.getAttribute("src")).toContain("tungstn-media-playback://media");
    expect(imageIcon?.getAttribute("src")).toContain("captain");
    const emojiIcon = container.querySelector<HTMLElement>("[data-slot='power-level-tag-icon'][data-icon-kind='emoji']");
    expect(emojiIcon?.textContent).toBe("🛠️");
  });

  it("reloads live when RoomUpdated renames a tag while the panel is open", async () => {
    vi.useFakeTimers();
    bridgeMocks.getRoomMembers.mockResolvedValue([
      member({ user_id: "@carol:example.com", display_name: "Carol", power_level: 25 }),
    ]);
    bridgeMocks.getRoomPowerLevelTags.mockResolvedValueOnce({
      source: "Cinny",
      can_edit: true,
      tags: [{ level: 25, name: "Helper", color: null, icon: null }],
    });

    await act(async () => {
      renderMemberList(root, false, "default");
    });
    await settle();
    expect(container.textContent).toContain("Helper");

    bridgeMocks.getRoomPowerLevelTags.mockResolvedValueOnce({
      source: "Cinny",
      can_edit: true,
      tags: [{ level: 25, name: "Mentor", color: "#30a46c", icon: null }],
    });

    await act(async () => {
      for (const listener of subscribers) {
        listener({
          domain: "RoomUpdated",
          payload: { client_id: "client-1", room_id: "!room:example.com" },
        });
      }
      await vi.advanceTimersByTimeAsync(250);
    });
    await settle();

    expect(container.textContent).toContain("Mentor");
    expect(container.textContent).not.toContain("Helper");
  });

  it("uses a stable SDK poster and layers animation for hover or autoplay", async () => {
    const avatarSource = "mxc://example.com/alice-gif";
    avatarCache.markOk(avatarCacheUrl(avatarSource, {
      clientId: "client-1",
      size: "xs",
      thumbnail: true,
    }));
    avatarCache.markOk(avatarCacheUrl(avatarSource, {
      clientId: "client-1",
      size: "xs",
    }));
    bridgeMocks.getRoomMembers.mockResolvedValue([
      member({
        avatar_url: avatarSource,
        display_name: "Alice",
      }),
    ]);

    await act(async () => {
      renderMemberList(root);
    });
    await settle();

    const staticAvatar = container.querySelector<HTMLImageElement>('img[alt="Alice"]');
    expect(staticAvatar?.getAttribute("src")).toContain(
      "tungstn-media-cache://thumbnail",
    );
    expect(staticAvatar?.getAttribute("src")).toContain("animated=false");

    const aliceRow = memberButton("Alice");
    await act(async () => {
      aliceRow?.dispatchEvent(
        new PointerEvent("pointerover", { bubbles: true }),
      );
    });
    expect(
      aliceRow
        ?.querySelector('[data-slot="avatar-motion-image"]')
        ?.getAttribute("src"),
    ).toContain("tungstn-media-playback://media");

    await act(async () => {
      renderMemberList(root, true);
    });

    const animatedAvatar = container.querySelector<HTMLImageElement>(
      '[data-slot="avatar-motion-image"]',
    );
    expect(animatedAvatar?.getAttribute("src")).toContain(
      "tungstn-media-playback://media",
    );
  });

  it("offers role changes for other members when power levels allow it", async () => {
    bridgeMocks.getRoomPermissions.mockResolvedValue({
      can_send_message: true,
      can_edit_name: false,
      can_edit_avatar: false,
      can_edit_topic: false,
      can_kick: false,
      can_ban: false,
      can_invite: false,
      can_change_roles: true,
      can_enable_e2ee: false,
      can_change_visibility: false,
      can_redact_others: false,
      can_edit_emoticons: false,
      can_edit_children: false,
      can_upgrade_room: false,
    });
    bridgeMocks.getRoomMembers.mockResolvedValue([
      member({ user_id: "@alice:example.com", display_name: "Alice", role: MemberRole.Administrator, power_level: 100 }),
      member({ user_id: "@bob:example.com", display_name: "Bob", role: MemberRole.Member, power_level: 0 }),
    ]);

    await act(async () => {
      renderMemberList(root);
    });
    await settle();

    const aliceButton = memberButton("Alice");
    expect(aliceButton).not.toBeUndefined();
    await openContextMenu(aliceButton!);
    await settle();
    expect(document.body.textContent).not.toContain("Change role");

    const bobButton = memberButton("Bob");
    expect(bobButton).not.toBeUndefined();
    await openContextMenu(bobButton!);
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Change role");
    });

    const changeRoleItem = menuItem("Change role");
    expect(changeRoleItem).not.toBeUndefined();
  });

  it("copies a member Matrix ID from the context menu", async () => {
    bridgeMocks.getRoomMembers.mockResolvedValue([
      member({ user_id: "@alice:example.com", display_name: "Alice" }),
    ]);

    await act(async () => {
      renderMemberList(root);
    });
    await settle();

    const aliceButton = memberButton("Alice");
    expect(aliceButton).not.toBeUndefined();
    await openContextMenu(aliceButton!);

    await vi.waitFor(() => {
      expect(menuItem("Copy User MXID")).not.toBeUndefined();
    });
    expect(menuItem("Ignore user")).toBeUndefined();

    await act(async () => {
      menuItem("Copy User MXID")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(bridgeMocks.writeClipboardText).toHaveBeenCalledWith("@alice:example.com");
  });

  it("opens a direct message for another member", async () => {
    bridgeMocks.getRoomMembers.mockResolvedValue([
      member({ user_id: "@bob:example.com", display_name: "Bob" }),
    ]);

    await act(async () => {
      renderMemberList(root);
    });
    await settle();
    await openContextMenu(memberButton("Bob")!);
    await vi.waitFor(() => expect(menuItem("Open DM")).not.toBeUndefined());

    await act(async () => {
      menuItem("Open DM")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(bridgeMocks.createDirectMessage).toHaveBeenCalledWith(
      "client-1",
      "@bob:example.com",
    );
  });

  it("fuzzy-filters members by display name and Matrix ID, ranking matches within matching sections", async () => {
    bridgeMocks.getRoomMembers.mockResolvedValue([
      member({
        user_id: "@admin-alex:example.com",
        display_name: "Alex Admin",
        role: MemberRole.Administrator,
        power_level: 100,
      }),
      member({
        user_id: "@abby:example.com",
        display_name: "Abby Obrien",
        role: MemberRole.Member,
        power_level: 0,
      }),
      member({
        user_id: "@bob:matrix.org",
        display_name: "Bob",
        role: MemberRole.Member,
        power_level: 0,
      }),
      member({
        user_id: "@charlie:example.org",
        display_name: null,
        role: MemberRole.Member,
        power_level: 0,
      }),
    ]);
    bridgeMocks.getRoomPowerLevels.mockResolvedValue(powerLevels({
      users: [
        { user_id: "@admin-alex:example.com", display_name: "Alex Admin", avatar_url: null, power_level: 100, can_edit: false },
      ],
    }));

    await act(async () => {
      renderMemberList(root, false, "default");
    });
    await settle();

    // Unfiltered: alphabetical within Member (@charlie, then Abby Obrien before Bob).
    expect(renderedMemberIds(container)).toEqual([
      "@admin-alex:example.com",
      "@charlie:example.org",
      "@abby:example.com",
      "@bob:matrix.org",
    ]);

    const searchInput = memberSearchInput(container);
    expect(searchInput).not.toBeNull();

    // Fuzzy query "bob" matches both "Bob" and "Abby Obrien", ranking exact "Bob" first and dropping empty Administrator section.
    await act(async () => {
      setInputValue(searchInput!, "bob");
    });
    expect(sectionHeaders(container)).toEqual(["Member— 2"]);
    expect(renderedMemberIds(container)).toEqual([
      "@bob:matrix.org",
      "@abby:example.com",
    ]);
    expect(highlightedRowText(container, "@bob:matrix.org")).toEqual({
      name: ["Bob"],
      userId: ["bob"],
    });
    expect(highlightedRowText(container, "@abby:example.com")).toEqual({
      name: ["b", "Ob"],
      userId: [],
    });

    // Multi-term query combining display name and Matrix homeserver highlights matches in both fields.
    await act(async () => {
      setInputValue(searchInput!, "bob matrix");
    });
    expect(sectionHeaders(container)).toEqual(["Member— 1"]);
    expect(renderedMemberIds(container)).toEqual(["@bob:matrix.org"]);
    expect(highlightedRowText(container, "@bob:matrix.org")).toEqual({
      name: ["Bob"],
      userId: ["bob", "matrix"],
    });

    // Fuzzy match against MXID when display_name is absent highlights the matched characters.
    await act(async () => {
      setInputValue(searchInput!, "chrle");
    });
    expect(renderedMemberIds(container)).toEqual(["@charlie:example.org"]);
    expect(highlightedRowText(container, "@charlie:example.org")).toEqual({
      name: ["ch", "rl", "e"],
      userId: ["ch", "rl", "e"],
    });

    // Smart-case: uppercase letter requires matching case.
    await act(async () => {
      setInputValue(searchInput!, "Alex");
    });
    expect(sectionHeaders(container)).toEqual(["Administrator— 1"]);
    expect(renderedMemberIds(container)).toEqual(["@admin-alex:example.com"]);
    expect(highlightedRowText(container, "@admin-alex:example.com")).toEqual({
      name: ["Alex"],
      userId: [],
    });

    await act(async () => {
      setInputValue(searchInput!, "ALEX");
    });
    expect(container.querySelector("[data-slot='member-list-empty']")?.textContent).toBe("No matching members.");
  });

  it("shows an empty state for zero matches in both densities and clears via button or Escape", async () => {
    bridgeMocks.getRoomMembers.mockResolvedValue([
      member({ user_id: "@alice:example.com", display_name: "Alice" }),
      member({ user_id: "@bob:example.com", display_name: "Bob" }),
    ]);

    await act(async () => {
      renderMemberList(root, false, "compact");
    });
    await settle();

    const searchInput = memberSearchInput(container)!;

    // Whitespace or separator-only queries leave all members visible.
    await act(async () => {
      setInputValue(searchInput, "   ");
    });
    expect(container.querySelector("[data-slot='member-list-empty']")).toBeNull();
    expect(renderedMemberIds(container)).toHaveLength(2);

    await act(async () => {
      setInputValue(searchInput, "---");
    });
    expect(container.querySelector("[data-slot='member-list-empty']")).toBeNull();
    expect(renderedMemberIds(container)).toHaveLength(2);

    // Non-matching query displays empty state instead of collapsing compact list to nothing.
    await act(async () => {
      setInputValue(searchInput, "zzzz");
    });
    const emptyState = container.querySelector<HTMLElement>("[data-slot='member-list-empty']");
    expect(emptyState?.getAttribute("role")).toBe("status");
    expect(emptyState?.textContent).toBe("No matching members.");
    expect(container.querySelector("[data-testid='member-list-viewport']")).toBeNull();

    // Clear button restores full list.
    const clearBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Clear member search"]');
    expect(clearBtn).not.toBeNull();
    await act(async () => {
      clearBtn!.click();
    });
    expect(searchInput.value).toBe("");
    expect(container.querySelector("[data-slot='member-list-empty']")).toBeNull();
    expect(renderedMemberIds(container)).toHaveLength(2);

    // Escape key clears active query and removes highlight marks too.
    await act(async () => {
      setInputValue(searchInput, "alce");
    });
    expect(renderedMemberIds(container)).toEqual(["@alice:example.com"]);
    expect(highlightedRowText(container, "@alice:example.com")).toEqual({
      name: ["Al", "ce"],
      userId: ["al", "ce"],
    });
    await act(async () => {
      searchInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(searchInput.value).toBe("");
    expect(renderedMemberIds(container)).toHaveLength(2);
    expect(container.querySelectorAll('mark[data-slot="fuzzy-highlight"]')).toHaveLength(0);
  });

  it("resets the member search query when switching rooms", async () => {
    bridgeMocks.getRoomMembers.mockImplementation((_clientId: string, roomId: string) => {
      if (roomId === "!room-2:example.com") {
        return Promise.resolve([
          member({ user_id: "@zoe:example.com", display_name: "Zoe" }),
        ]);
      }
      return Promise.resolve([
        member({ user_id: "@alice:example.com", display_name: "Alice" }),
        member({ user_id: "@bob:example.com", display_name: "Bob" }),
      ]);
    });

    await act(async () => {
      renderMemberList(root, false, "default", "!room-1:example.com");
    });
    await settle();

    const searchInput = memberSearchInput(container)!;
    await act(async () => {
      setInputValue(searchInput, "alice");
    });
    expect(renderedMemberIds(container)).toEqual(["@alice:example.com"]);

    await act(async () => {
      renderMemberList(root, false, "default", "!room-2:example.com");
    });
    await settle();

    expect(memberSearchInput(container)?.value).toBe("");
    expect(renderedMemberIds(container)).toEqual(["@zoe:example.com"]);
  });

  it("avoids cross-colon and scattered homeserver false positives while supporting substring server searches", async () => {
    bridgeMocks.getRoomMembers.mockResolvedValue([
      member({ user_id: "@duck.:matrix.org", display_name: "duck" }),
      member({ user_id: "@daniel:conduit.sonck.nl", display_name: "Daniël Sonck" }),
      member({ user_id: "@jade:starstruck.systems", display_name: "Jade" }),
    ]);

    await act(async () => {
      renderMemberList(root, false, "default");
    });
    await settle();

    const searchInput = memberSearchInput(container)!;

    await act(async () => {
      setInputValue(searchInput, "duck");
    });
    expect(renderedMemberIds(container)).toEqual(["@duck.:matrix.org"]);
    expect(highlightedRowText(container, "@duck.:matrix.org")).toEqual({
      name: ["duck"],
      userId: ["duck"],
    });

    await act(async () => {
      setInputValue(searchInput, "sonck.nl");
    });
    expect(renderedMemberIds(container)).toEqual(["@daniel:conduit.sonck.nl"]);
    expect(highlightedRowText(container, "@daniel:conduit.sonck.nl")).toEqual({
      name: [],
      userId: ["sonck.nl"],
    });

    await act(async () => {
      setInputValue(searchInput, "@jade:star");
    });
    expect(renderedMemberIds(container)).toEqual(["@jade:starstruck.systems"]);
    expect(highlightedRowText(container, "@jade:starstruck.systems")).toEqual({
      name: [],
      userId: ["@jade", "star"],
    });
  });

  it("marks member rows with data-username-hover in both default and compact densities", async () => {
    bridgeMocks.getRoomMembers.mockResolvedValue([
      member({ user_id: "@alice:example.com", display_name: "Alice" }),
    ]);

    for (const density of ["default", "compact"] as const) {
      await act(async () => {
        renderMemberList(root, false, density);
      });
      await settle();

      const rowButton = container.querySelector<HTMLButtonElement>("[data-slot='member-list-row'] button");
      expect(rowButton).not.toBeNull();
      expect(rowButton?.hasAttribute("data-username-hover")).toBe(true);
    }
  });

  it("reads permissions from useRoomPermissionsStore and own user ID from useClientStore without uncached IPC", async () => {
    useClientStore.setState({
      activeClientId: "client-1",
      myProfile: {
        user_id: "@alice:example.com",
        device_id: "DEV",
        display_name: "Alice",
        avatar_url: null,
        profile_status: null,
        profile_bio: null,
        username_style: null,
        username_style_state: "absent",
        banner_url: null,
        member_card_background: null,
        member_card_background_state: "absent",
      },
    });
    bridgeMocks.getRoomPermissions.mockResolvedValue({
      can_send_message: true,
      can_edit_name: false,
      can_edit_avatar: false,
      can_edit_topic: false,
      can_kick: false,
      can_ban: false,
      can_invite: false,
      can_change_roles: true,
      can_enable_e2ee: false,
      can_change_visibility: false,
      can_redact_others: false,
      can_edit_emoticons: false,
      can_edit_children: false,
      can_upgrade_room: false,
      can_pin_events: false,
    });
    // Pre-populate the keyed permissions store (as ChatView does before MemberList opens).
    await fetchRoomPermissions("client-1", "!room:example.com");
    bridgeMocks.getRoomPermissions.mockClear();

    bridgeMocks.getRoomMembers.mockResolvedValue([
      member({ user_id: "@alice:example.com", display_name: "Alice", role: MemberRole.Administrator, power_level: 100 }),
      member({ user_id: "@bob:example.com", display_name: "Bob", role: MemberRole.Member, power_level: 0 }),
    ]);

    await act(async () => {
      renderMemberList(root);
    });
    await settle();

    expect(bridgeMocks.getMyProfile).not.toHaveBeenCalled();
    expect(bridgeMocks.getRoomPermissions).not.toHaveBeenCalled();

    await openContextMenu(memberButton("Bob")!);
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Change role");
    });
  });
});

function memberSearchInput(container: HTMLElement): HTMLInputElement | null {
  return container.querySelector<HTMLInputElement>('input[role="searchbox"][aria-label="Search members"]');
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function sectionHeaders(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll<HTMLElement>("[data-slot='member-level-header']"))
    .map((el) => el.textContent ?? "");
}

function renderedMemberIds(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll<HTMLButtonElement>("[data-slot='member-list-row'] button"))
    .map((button) => button.querySelectorAll("p").item(1)?.textContent ?? "");
}

function highlightedRowText(
  container: HTMLElement,
  userId: string,
): { name: string[]; userId: string[] } {
  const button = Array.from(
    container.querySelectorAll<HTMLButtonElement>("[data-slot='member-list-row'] button"),
  ).find((entry) => entry.querySelectorAll("p").item(1)?.textContent === userId);
  const paragraphs = button?.querySelectorAll("p");
  const marksFrom = (node: Element | null | undefined) =>
    Array.from(node?.querySelectorAll<HTMLElement>('mark[data-slot="fuzzy-highlight"]') ?? [])
      .map((mark) => mark.textContent ?? "");
  return {
    name: marksFrom(paragraphs?.item(0)),
    userId: marksFrom(paragraphs?.item(1)),
  };
}

async function openContextMenu(target: HTMLElement): Promise<void> {
  await act(async () => {
    target.dispatchEvent(new MouseEvent("contextmenu", {
      bubbles: true,
      button: 2,
      clientX: 12,
      clientY: 12,
    }));
  });
}

function memberButton(label: string): HTMLButtonElement | undefined {
  return Array.from(document.body.querySelectorAll<HTMLButtonElement>("button"))
    .find((entry) => entry.textContent?.includes(label));
}

function menuItem(label: string): HTMLElement | undefined {
  return Array.from(document.body.querySelectorAll<HTMLElement>("[role='menuitem'], [role='menuitemradio']"))
    .find((entry) => entry.textContent?.includes(label));
}

async function settle(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}
