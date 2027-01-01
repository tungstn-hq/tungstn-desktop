// @vitest-environment happy-dom

import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RoomKnockRequests, SpaceSettingsState, SpaceSummary } from "@/core/types";
import { useSpaceStore } from "@/stores/space-store";
import { defaultSpacePermissions } from "../model/space-settings";
import { SpaceSettingsPage } from "./space-settings-page";

type CoreEventListener = (event: {
  domain: string;
  payload: Record<string, unknown>;
}) => void;

const coreEventListeners = vi.hoisted(() => new Set<CoreEventListener>());

const spaceBridgeMocks = vi.hoisted(() => ({
  getSpaceSettings: vi.fn(),
  getSpaceMembers: vi.fn(),
  getSpaceModerationState: vi.fn(),
}));

const roomBridgeMocks = vi.hoisted(() => ({
  getRoomKnockRequests: vi.fn(),
  acceptKnockRequest: vi.fn(),
  declineKnockRequest: vi.fn(),
  banKnockRequest: vi.fn(),
  getRoomPowerLevels: vi.fn(),
  getRoomPowerLevelTags: vi.fn(),
}));

vi.mock("@/core/bridge/events", () => ({
  onCoreEvent: (listener: CoreEventListener) => {
    coreEventListeners.add(listener);
    return () => {
      coreEventListeners.delete(listener);
    };
  },
}));

vi.mock("@/core/bridge/spaces", async () => {
  const actual = await vi.importActual<typeof import("@/core/bridge/spaces")>(
    "@/core/bridge/spaces",
  );
  return {
    ...actual,
    getSpaceSettings: (...args: unknown[]) => spaceBridgeMocks.getSpaceSettings(...args),
    getSpaceMembers: (...args: unknown[]) => spaceBridgeMocks.getSpaceMembers(...args),
    getSpaceModerationState: (...args: unknown[]) =>
      spaceBridgeMocks.getSpaceModerationState(...args),
  };
});

vi.mock("@/core/bridge/rooms", async () => {
  const actual = await vi.importActual<typeof import("@/core/bridge/rooms")>(
    "@/core/bridge/rooms",
  );
  return {
    ...actual,
    getRoomKnockRequests: (...args: unknown[]) => roomBridgeMocks.getRoomKnockRequests(...args),
    acceptKnockRequest: (...args: unknown[]) => roomBridgeMocks.acceptKnockRequest(...args),
    declineKnockRequest: (...args: unknown[]) => roomBridgeMocks.declineKnockRequest(...args),
    banKnockRequest: (...args: unknown[]) => roomBridgeMocks.banKnockRequest(...args),
    getRoomPowerLevels: (...args: unknown[]) => roomBridgeMocks.getRoomPowerLevels(...args),
    getRoomPowerLevelTags: (...args: unknown[]) => roomBridgeMocks.getRoomPowerLevelTags(...args),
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

vi.mock("../tabs/emoticons/space-emoticons-settings-tab", () => ({
  SpaceEmoticonsSettingsTab: () => <div data-testid="space-emoticons-panel">Space emoticons panel</div>,
}));

describe("SpaceSettingsPage", () => {
  let container: HTMLDivElement;
  let root: Root;
  let fetchSpacesMock: ReturnType<typeof vi.fn<(clientId?: string | null) => Promise<void>>>;
  let originalFetchSpaces: (clientId?: string | null) => Promise<void>;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    coreEventListeners.clear();
    originalFetchSpaces = useSpaceStore.getState().fetchSpaces;
    fetchSpacesMock = vi
      .fn<(clientId?: string | null) => Promise<void>>()
      .mockResolvedValue(undefined);
    useSpaceStore.setState({ fetchSpaces: fetchSpacesMock });

    spaceBridgeMocks.getSpaceSettings.mockReset();
    spaceBridgeMocks.getSpaceMembers.mockReset();
    spaceBridgeMocks.getSpaceModerationState.mockReset();
    roomBridgeMocks.getRoomKnockRequests.mockReset();
    roomBridgeMocks.acceptKnockRequest.mockReset();
    roomBridgeMocks.declineKnockRequest.mockReset();
    roomBridgeMocks.banKnockRequest.mockReset();
    roomBridgeMocks.getRoomPowerLevels.mockReset();
    roomBridgeMocks.getRoomPowerLevelTags.mockReset();

    spaceBridgeMocks.getSpaceSettings.mockResolvedValue(makeSettings());
    spaceBridgeMocks.getSpaceMembers.mockResolvedValue([]);
    spaceBridgeMocks.getSpaceModerationState.mockResolvedValue({
      banned_users: [],
      muted_users: [],
      message_threshold: 0,
      can_unban: false,
      can_unmute: false,
    });
    roomBridgeMocks.getRoomKnockRequests.mockResolvedValue(makeEmptyKnockRequests());
    roomBridgeMocks.acceptKnockRequest.mockResolvedValue(undefined);
    roomBridgeMocks.declineKnockRequest.mockResolvedValue(undefined);
    roomBridgeMocks.banKnockRequest.mockResolvedValue(undefined);
    roomBridgeMocks.getRoomPowerLevels.mockResolvedValue({
      can_edit: true,
      creator_user_ids: [],
      current_user_id: "@me:example.org",
      current_user_is_creator: false,
      current_user_power_level: 100,
      defaults: {
        users_default: 0,
        events_default: 0,
        state_default: 50,
        ban: 50,
        kick: 50,
        invite: 0,
        redact: 50,
      },
      users: [],
      events: [],
    });
    roomBridgeMocks.getRoomPowerLevelTags.mockResolvedValue({
      source: "None",
      tags: [],
      can_edit: false,
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    coreEventListeners.clear();
    useSpaceStore.setState({ fetchSpaces: originalFetchSpaces });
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
    expect(getButton("Emoticons")).not.toBeNull();
    expect(getButton("Members")).not.toBeNull();
    expect(getButton("Access Requests")).toBeNull();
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
      container.querySelector("[data-settings-sidebar-category-details]"),
    ).toBeNull();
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
    expect(getSectionHeader("general")?.classList.contains("h-14")).toBe(true);
    expect(getSectionHeader("general")?.classList.contains("border-b")).toBe(true);
    expect(
      getSectionHeader("general")?.firstElementChild?.classList.contains("h-full"),
    ).toBe(true);
    expect(
      getSectionHeader("general")?.firstElementChild?.classList.contains("h-14"),
    ).toBe(false);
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
    ).toEqual(["general", "visibility", "contents", "soundboard", "emoticons", "members", "roles", "advanced"]);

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

  it("shows Access Requests right after Members without duplicating requests in Members, accepts, and hides when cleared", async () => {
    roomBridgeMocks.getRoomKnockRequests
      .mockResolvedValueOnce(makePendingKnockRequests())
      .mockResolvedValue(makeEmptyKnockRequests());

    await act(async () => {
      root.render(createElement(SpaceSettingsPage, { space: makeSpace(), onClose: vi.fn() }));
    });

    await vi.waitFor(() => {
      expect(getButton("Access Requests")).not.toBeNull();
    });

    expect(
      Array.from(container.querySelectorAll<HTMLElement>("[data-settings-section-id]")).map(
        (section) => section.dataset.settingsSectionId,
      ),
    ).toEqual([
      "general",
      "visibility",
      "contents",
      "soundboard",
      "emoticons",
      "members",
      "access-requests",
      "roles",
      "advanced",
    ]);

    const accessRequestsContent = getSectionContent("access-requests");
    const membersContent = getSectionContent("members");
    expect(accessRequestsContent?.textContent).toContain("Alice");
    expect(accessRequestsContent?.textContent).toContain("@alice:example.org");
    expect(accessRequestsContent?.textContent).toContain("Please let me join");
    expect(membersContent?.textContent).not.toContain("Please let me join");
    expect(
      (container.textContent ?? "").split("Please let me join").length - 1,
    ).toBe(1);

    const acceptBtn = accessRequestsContent?.querySelector<HTMLButtonElement>(
      'button[aria-label="Accept request"]',
    );
    expect(acceptBtn).not.toBeNull();
    expect(
      accessRequestsContent?.querySelector<HTMLButtonElement>('button[aria-label="Decline request"]'),
    ).not.toBeNull();
    expect(
      accessRequestsContent?.querySelector<HTMLButtonElement>('button[aria-label="Ban requester"]'),
    ).not.toBeNull();

    const initialMembersCalls = spaceBridgeMocks.getSpaceMembers.mock.calls.length;
    const initialSettingsCalls = spaceBridgeMocks.getSpaceSettings.mock.calls.length;
    const initialKnockCalls = roomBridgeMocks.getRoomKnockRequests.mock.calls.length;

    await act(async () => {
      acceptBtn!.click();
    });

    await vi.waitFor(() => {
      expect(roomBridgeMocks.acceptKnockRequest).toHaveBeenCalledWith(
        "client-1",
        "!space:example.org",
        "@alice:example.org",
      );
      expect(getButton("Access Requests")).toBeNull();
    });

    expect(container.querySelector('[data-settings-section-id="access-requests"]')).toBeNull();
    expect(fetchSpacesMock).toHaveBeenCalledTimes(1);
    expect(fetchSpacesMock).toHaveBeenCalledWith("client-1");
    expect(spaceBridgeMocks.getSpaceSettings).toHaveBeenCalledTimes(initialSettingsCalls + 1);
    expect(spaceBridgeMocks.getSpaceMembers).toHaveBeenCalledTimes(initialMembersCalls + 1);
    expect(roomBridgeMocks.getRoomKnockRequests).toHaveBeenCalledTimes(initialKnockCalls + 1);
  });

  it("declines and bans pending space knock requests through roomBridge and reloads", async () => {
    roomBridgeMocks.getRoomKnockRequests.mockResolvedValue(makePendingKnockRequests());

    await act(async () => {
      root.render(createElement(SpaceSettingsPage, { space: makeSpace(), onClose: vi.fn() }));
    });

    await vi.waitFor(() => {
      expect(getSectionContent("access-requests")).not.toBeNull();
    });

    const section = getSectionContent("access-requests")!;
    const declineBtn = section.querySelector<HTMLButtonElement>('button[aria-label="Decline request"]')!;
    await act(async () => {
      declineBtn.click();
    });

    await vi.waitFor(() => {
      expect(roomBridgeMocks.declineKnockRequest).toHaveBeenCalledWith(
        "client-1",
        "!space:example.org",
        "@alice:example.org",
      );
    });

    const banBtn = section.querySelector<HTMLButtonElement>('button[aria-label="Ban requester"]')!;
    await act(async () => {
      banBtn.click();
    });

    await vi.waitFor(() => {
      expect(roomBridgeMocks.banKnockRequest).toHaveBeenCalledWith(
        "client-1",
        "!space:example.org",
        "@alice:example.org",
      );
    });
  });

  it("shows Access Requests with borderless error and Retry on a Knock space, and hides errors on Invite spaces", async () => {
    spaceBridgeMocks.getSpaceSettings.mockResolvedValue(
      makeSettings({ join_rule: "Knock", join_rule_raw: "knock" }),
    );
    roomBridgeMocks.getRoomKnockRequests
      .mockRejectedValueOnce(new Error("Homeserver timeout"))
      .mockResolvedValueOnce(makePendingKnockRequests());

    await act(async () => {
      root.render(createElement(SpaceSettingsPage, { space: makeSpace(), onClose: vi.fn() }));
    });

    await vi.waitFor(() => {
      expect(getButton("Access Requests")).not.toBeNull();
    });

    const section = getSectionContent("access-requests")!;
    const alert = section.querySelector<HTMLElement>('[role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert?.textContent).toContain("Homeserver timeout");
    expect(alert?.className).toContain("bg-destructive/10");
    expect(alert?.className).not.toContain("border ");

    const retryBtn = Array.from(section.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent?.trim() === "Retry",
    );
    expect(retryBtn).toBeDefined();

    await act(async () => {
      retryBtn!.click();
    });

    await vi.waitFor(() => {
      expect(section.textContent).toContain("Alice");
    });

    // Now verify Invite space hides Access Requests when getRoomKnockRequests rejects.
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    spaceBridgeMocks.getSpaceSettings.mockResolvedValue(
      makeSettings({ join_rule: "Invite", join_rule_raw: "invite" }),
    );
    roomBridgeMocks.getRoomKnockRequests.mockRejectedValue(new Error("Access check failed"));

    await act(async () => {
      root.render(createElement(SpaceSettingsPage, { space: makeSpace(), onClose: vi.fn() }));
    });

    await vi.waitFor(() => {
      expect(roomBridgeMocks.getRoomKnockRequests).toHaveBeenCalled();
    });
    expect(getButton("Access Requests")).toBeNull();
    expect(container.querySelector('[data-settings-section-id="access-requests"]')).toBeNull();
  });

  it("refreshes knock requests when a RoomUpdated core event fires for the space", async () => {
    roomBridgeMocks.getRoomKnockRequests
      .mockResolvedValueOnce(makeEmptyKnockRequests())
      .mockResolvedValueOnce(makePendingKnockRequests());

    await act(async () => {
      root.render(createElement(SpaceSettingsPage, { space: makeSpace(), onClose: vi.fn() }));
    });

    expect(getButton("Access Requests")).toBeNull();

    await act(async () => {
      for (const listener of coreEventListeners) {
        listener({
          domain: "RoomUpdated",
          payload: {
            client_id: "client-1",
            room_id: "!space:example.org",
          },
        });
      }
    });

    await vi.waitFor(() => {
      expect(getButton("Access Requests")).not.toBeNull();
      expect(getSectionContent("access-requests")?.textContent).toContain("Alice");
    });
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

function makeEmptyKnockRequests(): RoomKnockRequests {
  return {
    can_accept: false,
    can_ban: false,
    can_decline: false,
    requests: [],
  };
}

function makePendingKnockRequests(): RoomKnockRequests {
  return {
    can_accept: true,
    can_ban: true,
    can_decline: true,
    requests: [
      {
        avatar_url: null,
        display_name: "Alice",
        event_id: "$knock-1",
        is_seen: false,
        reason: "Please let me join",
        timestamp: 1,
        user_id: "@alice:example.org",
      },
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
