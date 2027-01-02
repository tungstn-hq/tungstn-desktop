// @vitest-environment happy-dom

import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RoomType, type RoomSummary, type SpaceRailSnapshot, type SpaceSummary } from "@/core/types";
import { avatarCache, avatarCacheUrl } from "@/shared/avatar-cache";
import { useClientStore } from "@/stores/client-store";
import { useNavigationMemoryStore } from "@/stores/navigation-memory-store";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";
import { Sidebar as SpaceRailSidebar } from "./sidebar";

const preferenceMocks = vi.hoisted(() => ({
  getPreference: vi.fn(),
  setPreference: vi.fn(),
}));

const rail = vi.hoisted(() => ({ current: null as SpaceRailSnapshot | null }));
vi.mock("@/core/bridge/preferences", async () => {
  const actual =
    await vi.importActual<typeof import("@/core/bridge/preferences")>(
      "@/core/bridge/preferences",
    );
  return {
    ...actual,
    getPreference: (key: string) => preferenceMocks.getPreference(key),
    setPreference: (key: string, value: unknown) =>
      preferenceMocks.setPreference(key, value),
  };
});

vi.mock("@/features/spaces", async () => {
  const actual = await vi.importActual<typeof import("@/features/spaces")>(
    "@/features/spaces",
  );
  return {
    ...actual,
    useSpaceRailHierarchy: () => rail.current,
  };
});

vi.mock("virtua", () => ({
  VList: ({
    children,
    className,
    data,
  }: {
    children: React.ReactNode | ((item: unknown, index: number) => React.ReactElement);
    className?: string;
    data?: ArrayLike<unknown>;
  }) =>
    createElement(
      "div",
      { className },
      typeof children === "function"
        ? Array.from(data ?? []).map((item, index) =>
            createElement(
              "div",
              { key: (item as { key?: string } | null | undefined)?.key ?? index },
              children(item, index),
            ),
          )
        : children,
    ),
}));

const baseRoom = (overrides: Partial<RoomSummary>): RoomSummary => ({
  client_id: "client-1",
  room_id: "!room:example.com",
  display_name: "General",
  avatar_url: null,
  topic: null,
  permalink: null,
  room_version: "10",
  upgrade: {
    predecessor_room_id: null,
    successor_room_id: null,
    successor_reason: null,
  },
  room_type: RoomType.Default,
  membership: "Joined",
  is_encrypted: false,
  is_direct: false,
  invite_sender_id: null,
  can_invite: true,
  unread_count: 0,
  highlight_count: 0,
  last_event_timestamp: 1,
  last_event_preview: null,
  push_rule: "Notify",
  member_count: 3,
  ...overrides,
});

const baseSpace = (overrides: Partial<SpaceSummary>): SpaceSummary => ({
  client_id: "client-1",
  space_id: "!space:example.com",
  display_name: "Workspace",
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
});

function supplySpaces(state: Partial<ReturnType<typeof useSpaceStore.getState>> & {spaces: SpaceSummary[]}) {
  useSpaceStore.setState(state);
  rail.current!.groups = state.spaces.map((parent) => ({parent, children: []}));
}

describe("Space rail sidebar", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    preferenceMocks.getPreference.mockReset();
    preferenceMocks.setPreference.mockReset();
    preferenceMocks.getPreference.mockResolvedValue(null);
    preferenceMocks.setPreference.mockResolvedValue(undefined);
    rail.current = { client_id: "client-1", generation: 1, revision: 0, groups: [], provisional_parents: [],
      badge_snapshot: {client_id: "client-1", generation: 1, revision: 0, badges: {
        home: {unread: 0, highlights: 0}, other_rooms: {unread: 0, highlights: 0},
        has_other_rooms: false, spaces: {}, folders: {}, space_notifications: {},
      }},
    };

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    useClientStore.setState({
      isLoggedIn: true,
      clientIds: ["client-1"],
      activeClientId: "client-1",
      homeserverInfo: null,
      isLoading: false,
      isRestoring: false,
      hasRestored: true,
      error: null,
      myProfile: {
        user_id: "@me:example.com",
        device_id: "DEVICE1",
        display_name: "Me",
        avatar_url: "https://example.com/me.png",
        profile_status: null,
        profile_bio: null,
        username_style: null,
        username_style_state: "absent",
        banner_url: null,
        member_card_background: null,
        member_card_background_state: "absent",
      },
    });
    useRoomStore.setState({
      rooms: [
        baseRoom({ room_id: "!chat:example.com", display_name: "Chat" }),
        baseRoom({ room_id: "!voice:example.com", display_name: "Voice Lounge", room_type: RoomType.VoipRoom }),
      ],
      activeRoomId: null,
      isLoading: false,
    });
    supplySpaces({
      spaces: [baseSpace({})],
      roomFilters: [{
        client_id: "client-1",
        space_id: "!space:example.com",
        room_ids: ["!chat:example.com", "!voice:example.com"],
      }],
      activeSpaceId: "!space:example.com",
      activeMetaSpace: null,
      isLoading: false,
    });
    useNavigationMemoryStore.setState({
      lastRoomByScope: {},
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function buttonWithLabel(label: string): HTMLButtonElement | undefined {
    return Array.from(container.querySelectorAll<HTMLButtonElement>("aside button"))
      .find((button) =>
        !button.closest("[inert]")
        && button.getAttribute("aria-label") === label,
      );
  }

  function railButtonLabels(): string[] {
    return Array.from(container.querySelectorAll<HTMLButtonElement>("aside button"))
      .filter((button) => !button.closest("[inert]") && button.dataset.slot !== "sortable-item-handle")
      .map((button) => button.getAttribute("aria-label") ?? "");
  }

  function pointerClick(button: HTMLButtonElement): void {
    button.dispatchEvent(new MouseEvent("mousedown", {
      bubbles: true,
      cancelable: true,
      button: 0,
      buttons: 1,
      clientX: 20,
      clientY: 20,
    }));
    button.dispatchEvent(new MouseEvent("mouseup", {
      bubbles: true,
      cancelable: true,
      button: 0,
      buttons: 0,
      clientX: 20,
      clientY: 20,
    }));
    button.click();
  }

  function railItemForButton(button: HTMLButtonElement): HTMLElement | null {
    let node: HTMLElement | null = button;
    while (node && node !== container) {
      if (node.hasAttribute("data-rail-sortable-item")) return node;
      node = node.parentElement;
    }
    return null;
  }

  function railIndicatorForButton(button: HTMLButtonElement): HTMLElement | null {
    let node: HTMLElement | null = button.parentElement;
    while (node && node !== container) {
      const indicator = node.querySelector<HTMLElement>(
        '[data-slot="rail-state-indicator"]',
      );
      if (indicator) return indicator;
      node = node.parentElement;
    }
    return null;
  }

  it("shows only direct-message mentions in the Home badge", async () => {
    supplySpaces({
      spaces: [baseSpace({})],
      activeSpaceId: "!space:example.com",
      isLoading: false,
    });
    useRoomStore.setState({
      rooms: [
        baseRoom({ room_id: "!chat:example.com", display_name: "Chat" }),
        baseRoom({
          room_id: "!dm:example.com",
          display_name: "Alice Example",
          is_direct: true,
          member_count: 2,
          unread_count: 4,
        }),
      ],
      activeRoomId: null,
      isLoading: false,
    });
    rail.current!.badge_snapshot.badges.home = { unread: 4, highlights: 0 };

    await act(async () => {
      root.render(createElement(SpaceRailSidebar, {}));
    });

    const railButtons = Array.from(
      container.querySelectorAll<HTMLButtonElement>("aside button"),
    );
    const homeButton = railButtons[0];
    expect(railButtons.some((button) => button.getAttribute("aria-label") === "Alice Example")).toBe(false);
    expect(homeButton).not.toBeUndefined();
    expect(homeButton!.getAttribute("aria-label")).toContain("4");
    expect(homeButton?.querySelector('[data-slot="rail-notification-badge"]')).toBeNull();
    expect(railIndicatorForButton(homeButton!)?.dataset.state).toBe("unread");
    expect(homeButton?.className).toContain("bg-card");
    expect(homeButton?.className).toContain("text-primary");
    expect(homeButton?.getAttribute("aria-current")).toBeNull();
    const homeSvg = homeButton?.querySelector("svg");
    expect(homeSvg).not.toBeNull();
    expect(homeSvg?.getAttribute("class") ?? "").not.toContain("text-white");

    await act(async () => {
      rail.current!.badge_snapshot.badges.home = { unread: 4, highlights: 2 };
      root.render(createElement(SpaceRailSidebar, {}));
    });

    const mentionedHomeButton = container.querySelector("aside button");
    expect(
      mentionedHomeButton?.querySelector('[data-slot="rail-notification-badge"]')?.textContent,
    ).toBe("2");

    await act(async () => {
      rail.current!.badge_snapshot.badges.home = { unread: 140, highlights: 140 };
      root.render(createElement(SpaceRailSidebar, {}));
    });

    const cappedHomeButton = container.querySelector("aside button");
    expect(cappedHomeButton).not.toBeNull();
    expect(cappedHomeButton!.getAttribute("aria-label")).toContain("99+");
    expect(
      cappedHomeButton?.querySelector('[data-slot="rail-notification-badge"]')?.textContent,
    ).toBe("99+");
  });

  it("shows the unread dot when any room in a space is unread", async () => {
    useSpaceStore.setState({
      activeSpaceId: null,
      activeMetaSpace: null,
    });
    rail.current!.badge_snapshot.badges.spaces["!space:example.com"] = { unread: 1, highlights: 0 };

    await act(async () => {
      root.render(createElement(SpaceRailSidebar, {}));
    });

    const spaceButton = buttonWithLabel("Workspace");
    expect(spaceButton).not.toBeUndefined();
    const indicator = railIndicatorForButton(spaceButton!);
    expect(indicator?.dataset.state).toBe("unread");
    expect(indicator?.className).toContain("h-2");
    expect(indicator?.className).toContain("group-hover/rail-item:h-4");
  });

  it("collapses direct SDK subspaces into four miniatures and expands them inline", async () => {
    const parent = baseSpace({
      space_id: "!parent:example.com",
      display_name: "Nederlandstalige Gesprekken",
    });
    const children = Array.from({ length: 5 }, (_, index) => baseSpace({
      space_id: `!child-${index + 1}:example.com`,
      display_name: index === 0 ? "Taal en literatuur" : `Child ${index + 1}`,
      avatar_url: `mxc://example.com/child-${index + 1}`,
    }));
    useRoomStore.setState({ rooms: [], activeRoomId: null, isLoading: false });
    supplySpaces({
      spaces: [],
      roomFilters: [],
      activeSpaceId: null,
      activeMetaSpace: null,
      isLoading: false,
    });

    rail.current!.groups = [{ parent, children }];
    await act(async () => {
      root.render(createElement(SpaceRailSidebar, {}));
    });

    const railList = container.querySelector('[data-slot="sortable-content"]');
    expect(railList?.className).toContain("gap-2");
    expect(railList?.className).toContain("py-1");
    expect(
      Array.from(railList?.querySelectorAll('[data-rail-sortable-item]') ?? [])
        .every((item) =>
          !item.className.includes("pt-")
          && !item.className.includes("pb-"),
        ),
    ).toBe(true);

    expect(railButtonLabels()).toEqual(["Messages", parent.display_name]);
    const collapsedTrigger = container.querySelector<HTMLButtonElement>(
      '[data-slot="space-rail-folder-trigger"]',
    );
    expect(collapsedTrigger).not.toBeNull();
    expect(collapsedTrigger?.getAttribute("aria-expanded")).toBe("false");
    const folderTransition = container.querySelector(
      '[data-slot="space-rail-folder-transition"]',
    );
    const collapsedContent = container.querySelector(
      '[data-slot="space-rail-folder-collapsed-content"]',
    );
    const expandedContent = container.querySelector(
      '[data-slot="space-rail-folder"]',
    );
    const groupContainer = container.querySelector(
      '[data-slot="space-rail-folder-container"]',
    );
    const folderChildren = Array.from(folderTransition?.children ?? []);
    expect(folderTransition?.className).toContain("transition-[height]");
    expect(folderTransition?.className).toContain(
      "ease-[cubic-bezier(0.33,1,0.68,1)]",
    );
    expect(folderTransition?.className).toContain("motion-reduce:transition-none");
    expect(folderTransition?.className).toContain("w-full");
    expect(folderTransition?.className).toContain("h-14");
    expect(groupContainer?.className).toContain("w-14");
    expect(groupContainer?.className).toContain("bg-card");
    expect(groupContainer?.className).not.toContain("ring-1");
    expect(
      collapsedTrigger?.querySelectorAll('[data-slot="avatar"]'),
    ).toHaveLength(4);
    expect(Array.from(collapsedTrigger?.querySelectorAll(
      '[data-slot="space-rail-folder-preview-avatar"]',
    ) ?? []).map((avatar) => avatar.getAttribute("data-space-id"))).toEqual([
      parent.space_id,
      ...children.slice(0, 3).map((child) => child.space_id),
    ]);
    const previewAvatars = Array.from(
      collapsedTrigger?.querySelectorAll<HTMLElement>(
        '[data-slot="space-rail-folder-preview-avatar"]',
      ) ?? [],
    );
    expect(collapsedContent?.className).toContain("inset-x-0");
    expect(collapsedContent?.className).toContain("top-0");
    expect(collapsedContent?.className).toContain("flex");
    expect(collapsedContent?.className).toContain("h-14");
    expect(collapsedContent?.className).toContain("items-center");
    expect(collapsedContent?.className).not.toContain("py-1");
    expect(collapsedTrigger?.className).toContain("size-11");
    expect(collapsedTrigger?.className).toContain("p-0");
    expect(collapsedTrigger?.className).toContain("gap-1");
    expect(collapsedTrigger?.className).not.toContain("gap-2");
    expect(collapsedTrigger?.className).not.toContain("hover:bg-");
    expect(collapsedTrigger?.className).not.toContain("hover:rounded");
    expect(
      previewAvatars.every((avatar) =>
        avatar.className.includes("flex")
        && avatar.className.includes("size-full")
        && avatar.className.includes("min-h-0")
        && avatar.className.includes("min-w-0"),
      ),
    ).toBe(true);
    expect(previewAvatars.map((avatar) =>
      avatar.querySelector('[data-slot="avatar"]')?.className,
    )).toEqual([
      expect.stringContaining("rounded-tl-sm"),
      expect.stringContaining("rounded-tr-sm"),
      expect.stringContaining("rounded-bl-sm"),
      expect.stringContaining("rounded-br-sm"),
    ]);
    expect(previewAvatars.every((avatar) =>
      avatar.querySelector('[data-slot="avatar"]')
        ?.className.includes("rounded-xs"),
    )).toBe(true);

    await act(async () => collapsedTrigger?.click());

    expect(railButtonLabels()).toEqual([
      "Messages",
      parent.display_name,
      `Collapse space: ${parent.display_name}`,
      ...children.map((child) => child.display_name),
    ]);
    expect(
      container.querySelector('[data-slot="space-rail-folder"]')
        ?.getAttribute("data-state"),
    ).toBe("expanded");
    expect(
      container.querySelector('[data-slot="space-rail-folder-transition"]'),
    ).toBe(folderTransition);
    expect(
      container.querySelector('[data-slot="space-rail-folder-collapsed-content"]'),
    ).toBe(collapsedContent);
    expect(container.querySelector('[data-slot="space-rail-folder"]'))
      .toBe(expandedContent);
    expect(expandedContent?.className).toContain("gap-2");
    expect(expandedContent?.className).toContain("py-1");
    expect(
      container.querySelector('[data-slot="space-rail-folder-container"]'),
    ).toBe(groupContainer);
    expect(Array.from(folderTransition?.children ?? [])).toEqual(folderChildren);
    expect(groupContainer?.className).toContain("ring-1");
    expect(
      container.querySelector('[data-slot="nav-icon-corner-action"]')
        ?.getAttribute("aria-expanded"),
    ).toBe("true");
    expect(
      container.querySelector('[data-slot="nav-icon-corner-action"] svg')
        ?.getAttribute("class"),
    ).toContain("lucide-chevron-up");
    expect(
      container.querySelector('[data-slot="nav-icon-corner-action"]')
        ?.getAttribute("class"),
    ).toContain("-bottom-0.5");
    expect(
      container.querySelector('[data-slot="nav-icon-corner-action"]')
        ?.getAttribute("class"),
    ).toContain("ml-1.5");
    expect(useSpaceStore.getState().activeSpaceId).toBeNull();

    const childButton = buttonWithLabel("Taal en literatuur");
    await act(async () => childButton?.click());
    expect(useSpaceStore.getState().activeSpaceId).toBe(children[0]?.space_id);
    expect(railIndicatorForButton(childButton!)?.dataset.state).toBe("active");

    await act(async () => {
      container.querySelector<HTMLButtonElement>(
        '[data-slot="nav-icon-corner-action"]',
      )?.click();
    });
    expect(container.querySelector('[data-slot="space-rail-folder-trigger"]')).not.toBeNull();
    expect(useSpaceStore.getState().activeSpaceId).toBe(children[0]?.space_id);

    await act(async () => {
      useSpaceStore.setState((state) => ({ spaces: [...state.spaces] }));
    });

    expect(container.querySelector('[data-slot="space-rail-folder-trigger"]')).not.toBeNull();
    expect(
      container.querySelector('[data-slot="space-rail-folder"]')
        ?.getAttribute("data-state"),
    ).toBe("collapsed");
  });

  it("keeps an SDK static poster and reveals only confirmed animation on hover", async () => {
    const avatarUrl = "mxc://media.example.test/animated-space-avatar";
    avatarCache.markOk(avatarCacheUrl(avatarUrl, {
      clientId: "client-1",
      size: "sm",
      thumbnail: true,
    }));
    supplySpaces({
      spaces: [
        baseSpace({
          space_id: "!animated-space:example.test",
          display_name: "Animated Space",
          avatar_url: avatarUrl,
        }),
      ],
      activeSpaceId: "!animated-space:example.test",
      activeMetaSpace: null,
      isLoading: false,
    });

    await act(async () => {
      root.render(createElement(SpaceRailSidebar, {}));
    });

    const spaceButton = buttonWithLabel("Animated Space");
    expect(spaceButton).not.toBeUndefined();
    expect(spaceButton!.className).toContain("h-11");
    expect(spaceButton!.className).toContain("w-11");
    expect(spaceButton!.className).toContain("p-0");

    const avatar = spaceButton!.querySelector<HTMLElement>(
      '[data-slot="avatar"]',
    );
    expect(avatar).not.toBeNull();
    expect(avatar!.getAttribute("data-appearance")).toBe("space-rail");
    expect(avatar!.className).toContain("h-full");
    expect(avatar!.className).toContain("w-full");

    const poster = spaceButton!.querySelector<HTMLImageElement>(
      'img[alt="Animated Space"]',
    );
    expect(poster).not.toBeNull();
    expect(poster!.getAttribute("src")).toContain(
      "tungstn-media-cache://thumbnail",
    );
    expect(poster!.getAttribute("src")).toContain("animated=false");

    const hoverImage = spaceButton!.querySelector<HTMLImageElement>(
      '[data-slot="avatar-motion-image"]',
    );
    expect(hoverImage).toBeNull();

    await act(async () => {
      spaceButton!.dispatchEvent(
        new PointerEvent("pointerover", { bubbles: true }),
      );
    });

    const activeHoverImage = spaceButton!.querySelector<HTMLImageElement>(
      '[data-slot="avatar-motion-image"]',
    );
    expect(activeHoverImage).not.toBeNull();
    expect(activeHoverImage!.getAttribute("src")).toContain(
      "tungstn-media-playback://media",
    );
    expect(activeHoverImage!.getAttribute("src")).toContain(
      "animatedOnly=true",
    );
    expect(activeHoverImage!.getAttribute("src")).toContain(
      "animationProbeVersion=2",
    );
    expect(activeHoverImage!.className).toContain("opacity-0");

    await act(async () => {
      activeHoverImage!.dispatchEvent(new Event("load"));
    });
    expect(activeHoverImage!.className).toContain("opacity-100");
  });

  it("renders the supplied order with no room, space or Contents data", async () => {
    useRoomStore.setState({ rooms: [] });
    useSpaceStore.setState({ spaces: [], roomFilters: [] });
    rail.current!.groups = ["Gamma","Beta","Alpha"].map((name) => ({
      parent: baseSpace({space_id: `!${name}:example.com`, display_name:name}), children: [],
    }));
    await act(async () => { root.render(createElement(SpaceRailSidebar)); });
    expect(railButtonLabels()).toEqual(["Messages","Gamma","Beta","Alpha"]);
  });

  it("treats a stationary pointer press as navigation when space sorting is enabled", async () => {
    useRoomStore.setState({ rooms: [], activeRoomId: null, isLoading: false });
    supplySpaces({
      spaces: [
        baseSpace({ space_id: "!alpha:example.com", display_name: "Alpha" }),
        baseSpace({ space_id: "!beta:example.com", display_name: "Beta" }),
      ],
      activeSpaceId: "!alpha:example.com",
      activeMetaSpace: null,
      isLoading: false,
    });

    await act(async () => {
      root.render(createElement(SpaceRailSidebar, {}));
    });

    const betaButton = buttonWithLabel("Beta");
    expect(betaButton).not.toBeUndefined();

    await act(async () => {
      pointerClick(betaButton!);
    });

    expect(useSpaceStore.getState().activeSpaceId).toBe("!beta:example.com");
    expect(railButtonLabels()).toEqual(["Messages", "Alpha", "Beta"]);
  });

  it("keeps a single space rail item clickable when sorting is disabled", async () => {
    useRoomStore.setState({ rooms: [], activeRoomId: null, isLoading: false });
    supplySpaces({
      spaces: [
        baseSpace({ space_id: "!solo:example.com", display_name: "Solo" }),
      ],
      activeSpaceId: null,
      activeMetaSpace: null,
      isLoading: false,
    });

    await act(async () => {
      root.render(createElement(SpaceRailSidebar, {}));
    });

    const soloButton = buttonWithLabel("Solo");
    expect(soloButton).not.toBeUndefined();
    const railItem = railItemForButton(soloButton!);
    expect(railItem).not.toBeNull();
    expect(railItem?.className).not.toContain("pointer-events-none");

    await act(async () => {
      pointerClick(soloButton!);
    });

    expect(useSpaceStore.getState().activeSpaceId).toBe("!solo:example.com");
  });

  it("renders the supplied Other rooms unread and highlight badges", async () => {
    rail.current!.badge_snapshot.badges.has_other_rooms = true;
    supplySpaces({
      spaces: [baseSpace({})],
      activeSpaceId: null,
      activeMetaSpace: null,
      isLoading: false,
    });
    useRoomStore.setState({
      rooms: [
        baseRoom({ room_id: "!chat:example.com", display_name: "Chat" }),
        baseRoom({ room_id: "!orphan:example.com", display_name: "Other Room" }),
      ],
      activeRoomId: null,
      isLoading: false,
    });
    rail.current!.badge_snapshot.badges.other_rooms = { unread: 5, highlights: 0 };

    await act(async () => {
      root.render(createElement(SpaceRailSidebar, {}));
    });

    const otherRoomsButton = buttonWithLabel("Other rooms");
    expect(otherRoomsButton).not.toBeUndefined();
    expect(
      otherRoomsButton?.querySelector('[data-slot="rail-notification-badge"]'),
    ).toBeNull();
    expect(railIndicatorForButton(otherRoomsButton!)?.dataset.state).toBe("unread");

    await act(async () => {
      rail.current!.badge_snapshot.badges.other_rooms = { unread: 5, highlights: 3 };
      root.render(createElement(SpaceRailSidebar, {}));
    });

    expect(
      buttonWithLabel("Other rooms")
        ?.querySelector('[data-slot="rail-notification-badge"]')?.textContent,
    ).toBe("3");

    await act(async () => {
      buttonWithLabel("Other rooms")!.click();
    });

    expect(useSpaceStore.getState().activeMetaSpace).toBe("otherRooms");
    expect(useRoomStore.getState().activeRoomId).toBeNull();
  });

  it("restores the remembered room when switching between home, other rooms, and spaces", async () => {
    rail.current!.badge_snapshot.badges.has_other_rooms = true;
    supplySpaces({
      spaces: [baseSpace({})],
      roomFilters: [{
        client_id: "client-1",
        space_id: "!space:example.com",
        room_ids: ["!space-room:example.com"],
      }],
      activeSpaceId: "!space:example.com",
      activeMetaSpace: null,
      isLoading: false,
    });
    useRoomStore.setState({
      rooms: [
        baseRoom({
          room_id: "!dm:example.com",
          display_name: "Alice Example",
          is_direct: true,
          member_count: 2,
        }),
        baseRoom({ room_id: "!orphan:example.com", display_name: "Other Room" }),
        baseRoom({ room_id: "!space-room:example.com", display_name: "Space Room" }),
      ],
      activeRoomId: "!space-room:example.com",
      isLoading: false,
    });
    useNavigationMemoryStore.getState().rememberRoom(
      { kind: "home", clientId: "client-1" },
      "!dm:example.com",
    );
    useNavigationMemoryStore.getState().rememberRoom(
      { kind: "otherRooms", clientId: "client-1" },
      "!orphan:example.com",
    );
    useNavigationMemoryStore.getState().rememberRoom(
      { kind: "space", clientId: "client-1", spaceId: "!space:example.com" },
      "!space-room:example.com",
    );

    await act(async () => {
      root.render(createElement(SpaceRailSidebar, {}));
    });

    await act(async () => {
      buttonWithLabel("Messages")?.click();
    });

    expect(useSpaceStore.getState().activeSpaceId).toBeNull();
    expect(useSpaceStore.getState().activeMetaSpace).toBeNull();
    expect(useRoomStore.getState().activeRoomId).toBe("!dm:example.com");

    // Re-clicking the already-active Messages icon while in a DM requests Inbox.
    const { useNavigationStore } = await import("@/features/navigation");
    useNavigationStore.setState({ pending: null });
    await act(async () => {
      buttonWithLabel("Messages")?.click();
    });
    expect(useNavigationStore.getState().pending?.destination).toEqual({ kind: "inbox" });

    await act(async () => {
      buttonWithLabel("Other rooms")?.click();
    });

    expect(useSpaceStore.getState().activeSpaceId).toBeNull();
    expect(useSpaceStore.getState().activeMetaSpace).toBe("otherRooms");
    expect(useRoomStore.getState().activeRoomId).toBe("!orphan:example.com");

    await act(async () => {
      buttonWithLabel("Workspace")?.click();
    });

    expect(useSpaceStore.getState().activeSpaceId).toBe("!space:example.com");
    expect(useSpaceStore.getState().activeMetaSpace).toBeNull();
    expect(useRoomStore.getState().activeRoomId).toBe("!space-room:example.com");
  });

  it("clears the active room when switching rail scopes with remembered rooms disabled", async () => {
    preferenceMocks.getPreference.mockImplementation(async (key: string) =>
      key.endsWith("navigation.remember_last_open_room") ? false : null,
    );
    supplySpaces({
      spaces: [baseSpace({})],
      activeSpaceId: "!space:example.com",
      activeMetaSpace: null,
      isLoading: false,
    });
    useRoomStore.setState({
      rooms: [
        baseRoom({
          room_id: "!dm:example.com",
          display_name: "Alice Example",
          is_direct: true,
          member_count: 2,
        }),
        baseRoom({ room_id: "!space-room:example.com", display_name: "Space Room" }),
      ],
      activeRoomId: "!space-room:example.com",
      isLoading: false,
    });
    useNavigationMemoryStore.getState().rememberRoom(
      { kind: "home", clientId: "client-1" },
      "!dm:example.com",
    );

    await act(async () => {
      root.render(createElement(SpaceRailSidebar, {}));
    });

    await vi.waitFor(() => {
      expect(preferenceMocks.getPreference).toHaveBeenCalledWith(
        "accounts.client-1.navigation.remember_last_open_room",
      );
    });

    await act(async () => {
      buttonWithLabel("Messages")?.click();
    });

    expect(useSpaceStore.getState().activeSpaceId).toBeNull();
    expect(useSpaceStore.getState().activeMetaSpace).toBeNull();
    expect(useRoomStore.getState().activeRoomId).toBeNull();
  });
  it("separates destination activation from the keyboard reorder handle", async () => {
    supplySpaces({ spaces: [
      baseSpace({ space_id: "!alpha:example.com", display_name: "Alpha" }),
      baseSpace({ space_id: "!beta:example.com", display_name: "Beta" }),
    ], activeSpaceId: "!alpha:example.com" });
    await act(async () => root.render(createElement(SpaceRailSidebar)));
    const destination = buttonWithLabel("Alpha")!;
    const item = railItemForButton(destination)!;
    const handle = item.querySelector<HTMLButtonElement>('[data-slot="sortable-item-handle"]')!;
    expect(item.getAttribute("role")).toBeNull();
    expect(item.tabIndex).toBe(-1);
    expect(destination.getAttribute("aria-current")).toBe("page");
    expect(handle.getAttribute("aria-label")).toBe("Reorder Alpha");
    expect(handle.getAttribute("aria-describedby")).toBeTruthy();
    expect(destination.contains(handle)).toBe(false);
    destination.focus();
    await act(async () => destination.dispatchEvent(new KeyboardEvent("keydown", { code: "Space", key: " ", bubbles: true })));
    expect(item.hasAttribute("data-dragging")).toBe(false);
    handle.focus();
    await act(async () => handle.dispatchEvent(new KeyboardEvent("keydown", { code: "Space", key: " ", bubbles: true })));
    expect(item.hasAttribute("data-dragging")).toBe(true);
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { code: "Escape", key: "Escape", bubbles: true })));
    expect(item.hasAttribute("data-dragging")).toBe(false);
    expect(useSpaceStore.getState().activeSpaceId).toBe("!alpha:example.com");
  });

  it("harmonizes corner badge sizing and edge-center offsets across Home, Other rooms, Spaces, and Folders", async () => {
    const solo = baseSpace({ space_id: "!solo:example.com", display_name: "Solo Space" });
    const folderParent = baseSpace({ space_id: "!folder:example.com", display_name: "Folder Space" });
    const folderChild = baseSpace({ space_id: "!sub:example.com", display_name: "Sub Space" });

    supplySpaces({
      spaces: [],
      roomFilters: [],
      activeSpaceId: solo.space_id,
      activeMetaSpace: null,
      isLoading: false,
    });
    rail.current!.groups = [
      { parent: solo, children: [] },
      { parent: folderParent, children: [folderChild] },
    ];
    rail.current!.badge_snapshot.badges.has_other_rooms = true;
    rail.current!.badge_snapshot.badges.home = { unread: 1, highlights: 1 };
    rail.current!.badge_snapshot.badges.other_rooms = { unread: 9, highlights: 9 };
    rail.current!.badge_snapshot.badges.spaces[solo.space_id] = { unread: 12, highlights: 12 };
    rail.current!.badge_snapshot.badges.spaces[folderParent.space_id] = { unread: 4, highlights: 4 };
    rail.current!.badge_snapshot.badges.spaces[folderChild.space_id] = { unread: 120, highlights: 120 };
    rail.current!.badge_snapshot.badges.folders[folderParent.space_id] = { unread: 124, highlights: 124 };

    await act(async () => {
      root.render(createElement(SpaceRailSidebar, {}));
    });

    const homeButton = container.querySelector<HTMLButtonElement>("aside button");
    const homeBadge = homeButton?.querySelector<HTMLElement>('[data-slot="rail-notification-badge"]');
    expect(homeButton?.className).toContain("group/rail-button");
    expect(homeBadge?.dataset.size).toBe("sm");
    expect(homeBadge?.dataset.corner).toBe("circle");
    expect(homeBadge?.dataset.surface).toBe("sidebar");
    expect(homeBadge?.className).toContain("-right-0.5");
    expect(homeBadge?.className).toContain("-top-0.5");
    expect(homeBadge?.textContent).toBe("1");

    const otherButton = buttonWithLabel("Other rooms");
    const otherBadge = otherButton?.querySelector<HTMLElement>('[data-slot="rail-notification-badge"]');
    expect(otherButton?.className).toContain("group/rail-button");
    expect(otherBadge?.dataset.corner).toBe("circle");
    expect(otherBadge?.className).toContain("-right-0.5");
    expect(otherBadge?.className).toContain("-top-0.5");
    expect(otherBadge?.textContent).toBe("9");

    const activeSpaceBadge = buttonWithLabel("Solo Space")
      ?.querySelector<HTMLElement>('[data-slot="rail-notification-badge"]');
    expect(activeSpaceBadge?.dataset.corner).toBe("squircle");
    expect(activeSpaceBadge?.dataset.surface).toBe("sidebar");
    expect(activeSpaceBadge?.className).toContain("-right-0.5");
    expect(activeSpaceBadge?.className).toContain("-top-0.5");
    expect(activeSpaceBadge?.textContent).toBe("12");

    const collapsedTrigger = container.querySelector<HTMLButtonElement>(
      '[data-slot="space-rail-folder-trigger"]',
    );
    const collapsedBadge = collapsedTrigger?.querySelector<HTMLElement>(
      '[data-slot="rail-notification-badge"]',
    );
    expect(collapsedBadge?.dataset.corner).toBe("squircle");
    expect(collapsedBadge?.dataset.surface).toBe("container");
    expect(collapsedBadge?.className).toContain("ring-card");
    expect(collapsedBadge?.className).toContain("-right-0.5");
    expect(collapsedBadge?.className).toContain("-top-0.5");
    expect(collapsedBadge?.textContent).toBe("99+");

    await act(async () => collapsedTrigger?.click());

    const expandedFolder = container.querySelector('[data-slot="space-rail-folder"]');
    const expandedBadges = Array.from(
      expandedFolder?.querySelectorAll<HTMLElement>('[data-slot="rail-notification-badge"]') ?? [],
    );
    expect(expandedBadges).toHaveLength(2);
    expect(expandedBadges.map((badge) => badge.textContent)).toEqual(["4", "99+"]);
    expect(expandedBadges.every((badge) => badge.dataset.surface === "container")).toBe(true);
    expect(expandedBadges.every((badge) => badge.dataset.corner === "circle")).toBe(true);
    expect(expandedBadges.every((badge) => badge.className.includes("-right-0.25"))).toBe(true);
    expect(expandedBadges.every((badge) => badge.className.includes("-top-0.25"))).toBe(true);

    // Activate Home so its corner switches from rounded-xl (circle) to rounded-2xl (squircle)
    await act(async () => homeButton?.click());
    const activeHomeBadge = container
      .querySelector<HTMLButtonElement>("aside button")
      ?.querySelector<HTMLElement>('[data-slot="rail-notification-badge"]');
    expect(activeHomeBadge?.dataset.corner).toBe("squircle");
    expect(activeHomeBadge?.className).toContain("-right-0.75");
    expect(activeHomeBadge?.className).toContain("-top-0.75");
  });

  it("renders two-line hover tooltip without a rail mute badge from badges.space_notifications on standalone spaces", async () => {
    useSpaceStore.setState({ activeSpaceId: null, activeMetaSpace: null });
    rail.current!.badge_snapshot.badges.space_notifications = {
      "!space:example.com": { mode: "Muted", joined_room_count: 2, all_default: false },
    };

    await act(async () => {
      root.render(createElement(SpaceRailSidebar, {}));
    });

    const workspaceButton = buttonWithLabel("Workspace");
    expect(workspaceButton).not.toBeUndefined();
    expect(workspaceButton?.querySelector('[data-slot="rail-muted-badge"]')).toBeNull();
    expect(workspaceButton?.querySelector('[data-slot="avatar"]')?.className).not.toContain("opacity-55");

    await act(async () => {
      workspaceButton!.focus();
    });

    await vi.waitFor(() => {
      const tooltip = document.body.querySelector<HTMLElement>('[data-slot="tooltip-content"]');
      expect(tooltip?.textContent).toContain("Workspace");
      expect(tooltip?.querySelector('[data-slot="space-rail-tooltip-status"]')?.textContent).toBe("Muted");
    });
  });

});
