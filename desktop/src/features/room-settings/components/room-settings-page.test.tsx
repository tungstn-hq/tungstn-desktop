// @vitest-environment happy-dom

import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RoomType, type RoomKnockRequests, type RoomSummary } from "@/core/types";
import { useRoomStore } from "@/stores/room-store";
import { RoomSettingsPage } from "./room-settings-page";

type CoreEventListener = (event: {
  domain: string;
  payload: Record<string, unknown>;
}) => void;

const coreEventListeners = vi.hoisted(() => new Set<CoreEventListener>());

const roomBridgeMocks = vi.hoisted(() => ({
  acceptKnockRequest: vi.fn(),
  getRoomBridgeState: vi.fn(),
  getRoomAccessSettings: vi.fn(),
  getRoomKnockRequests: vi.fn(),
  getRoomMembers: vi.fn(),
  getRoomModerationState: vi.fn(),
  getRoomPollHistoryState: vi.fn(),
  getRoomPermissions: vi.fn(),
  getRoomPowerLevels: vi.fn(),
  getRoomPowerLevelTags: vi.fn(),
  getRoomVersionsCapability: vi.fn(),
}));

const preferenceBridgeMocks = vi.hoisted(() => ({
  getPreference: vi.fn(),
  setPreference: vi.fn(),
}));

vi.mock("@/core/bridge/events", () => ({
  onCoreEvent: (listener: CoreEventListener) => {
    coreEventListeners.add(listener);
    return () => {
      coreEventListeners.delete(listener);
    };
  },
}));

vi.mock("@/core/bridge/rooms", async () => {
  const actual = await vi.importActual<typeof import("@/core/bridge/rooms")>(
    "@/core/bridge/rooms",
  );
  return {
    ...actual,
    acceptKnockRequest: (...args: unknown[]) => roomBridgeMocks.acceptKnockRequest(...args),
    getRoomAccessSettings: () => roomBridgeMocks.getRoomAccessSettings(),
    getRoomBridgeState: () => roomBridgeMocks.getRoomBridgeState(),
    getRoomKnockRequests: (...args: unknown[]) => roomBridgeMocks.getRoomKnockRequests(...args),
    getRoomMembers: (...args: unknown[]) => roomBridgeMocks.getRoomMembers(...args),
    getRoomModerationState: (...args: unknown[]) => roomBridgeMocks.getRoomModerationState(...args),
    getRoomPollHistoryState: () => roomBridgeMocks.getRoomPollHistoryState(),
    getRoomPermissions: () => roomBridgeMocks.getRoomPermissions(),
    getRoomPowerLevels: (...args: unknown[]) => roomBridgeMocks.getRoomPowerLevels(...args),
    getRoomPowerLevelTags: (...args: unknown[]) => roomBridgeMocks.getRoomPowerLevelTags(...args),
    getRoomVersionsCapability: () => roomBridgeMocks.getRoomVersionsCapability(),
  };
});

vi.mock("@/core/bridge/preferences", () => ({
  getPreference: (key: string) => preferenceBridgeMocks.getPreference(key),
  setPreference: (key: string, value: unknown) => preferenceBridgeMocks.setPreference(key, value),
}));

vi.mock("@/features/timeline", () => ({
  RoomEmoticonsSettings: () => <div data-testid="room-emoticons-panel">Room emoticons panel</div>,
}));

vi.mock("./room-settings/room-general-settings", () => ({
  RoomGeneralSettings: () => <div data-testid="room-general-panel">Room general panel</div>,
}));

vi.mock("./room-settings/room-members-settings", () => ({
  MembersSettings: () => <div data-testid="room-members-panel">Room members panel</div>,
}));

vi.mock("./room-settings/room-security-settings", () => ({
  RoomSecuritySettings: () => <div data-testid="room-security-panel">Room security panel</div>,
}));

vi.mock("../tabs/soundboard/room-soundboard-settings-tab", () => ({
  RoomSoundboardSettingsTab: () => <div data-testid="room-soundboard-panel">Room soundboard panel</div>,
}));

describe("RoomSettingsPage", () => {
  let container: HTMLDivElement;
  let root: Root;
  let fetchRoomsMock: ReturnType<typeof vi.fn<(clientId?: string | null) => Promise<void>>>;
  let originalFetchRooms: (clientId?: string | null) => Promise<void>;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    coreEventListeners.clear();
    originalFetchRooms = useRoomStore.getState().fetchRooms;
    fetchRoomsMock = vi
      .fn<(clientId?: string | null) => Promise<void>>()
      .mockResolvedValue(undefined);
    useRoomStore.setState({ fetchRooms: fetchRoomsMock });

    roomBridgeMocks.acceptKnockRequest.mockReset();
    roomBridgeMocks.getRoomPermissions.mockReset();
    roomBridgeMocks.getRoomAccessSettings.mockReset();
    roomBridgeMocks.getRoomBridgeState.mockReset();
    roomBridgeMocks.getRoomKnockRequests.mockReset();
    roomBridgeMocks.getRoomMembers.mockReset();
    roomBridgeMocks.getRoomModerationState.mockReset();
    roomBridgeMocks.getRoomPollHistoryState.mockReset();
    roomBridgeMocks.getRoomPowerLevels.mockReset();
    roomBridgeMocks.getRoomPowerLevelTags.mockReset();
    roomBridgeMocks.getRoomVersionsCapability.mockReset();
    preferenceBridgeMocks.getPreference.mockReset();
    preferenceBridgeMocks.setPreference.mockReset();
    roomBridgeMocks.acceptKnockRequest.mockResolvedValue(undefined);
    roomBridgeMocks.getRoomPermissions.mockResolvedValue(null);
    roomBridgeMocks.getRoomAccessSettings.mockResolvedValue(null);
    roomBridgeMocks.getRoomBridgeState.mockResolvedValue({ events: [] });
    roomBridgeMocks.getRoomKnockRequests.mockResolvedValue({
      can_accept: false,
      can_ban: false,
      can_decline: false,
      requests: [],
    });
    roomBridgeMocks.getRoomMembers.mockResolvedValue([]);
    roomBridgeMocks.getRoomModerationState.mockResolvedValue({
      banned_users: [],
      muted_users: [],
      message_threshold: 0,
      can_unban: false,
      can_unmute: false,
    });
    roomBridgeMocks.getRoomPollHistoryState.mockResolvedValue({
      is_supported: false,
      polls: [],
    });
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
    roomBridgeMocks.getRoomVersionsCapability.mockResolvedValue(null);
    preferenceBridgeMocks.getPreference.mockResolvedValue(null);
    preferenceBridgeMocks.setPreference.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    coreEventListeners.clear();
    useRoomStore.setState({ fetchRooms: originalFetchRooms });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("renders room settings as continuous sections with synchronized navigation", async () => {
    await act(async () => {
      root.render(createElement(RoomSettingsPage, { room: makeRoom(), onClose: vi.fn() }));
    });

    expect(getButton("General")).not.toBeNull();
    expect(getButton("Access")).not.toBeNull();
    expect(getButton("Emoticons")).not.toBeNull();
    expect(getButton("Soundboard")).not.toBeNull();
    expect(getButton("Notifications")).not.toBeNull();
    expect(getButton("Members")).not.toBeNull();
    expect(getButton("Roles")).not.toBeNull();
    expect(getButton("Security")).not.toBeNull();
    expect(container.textContent).toContain("Room general panel");
    const sidebarHeader = container.querySelector<HTMLElement>(
      "[data-settings-sidebar-header]",
    );
    const sidebarCategory = container.querySelector<HTMLElement>(
      "[data-settings-sidebar-category]",
    );
    expect(sidebarHeader?.classList.contains("h-14")).toBe(true);
    expect(sidebarHeader?.textContent).toContain("Room Settings");
    expect(sidebarHeader?.textContent).not.toContain("Room name");
    expect(sidebarCategory?.textContent).toBe("Room name");
    const layout = container.querySelector<HTMLElement>("[data-settings-layout]");
    const main = container.querySelector<HTMLElement>("[data-settings-main]");
    const scroller = container.querySelector<HTMLElement>("[data-scroll-container]");
    expect(layout?.classList.contains("overflow-hidden")).toBe(true);
    expect(layout?.classList.contains("h-full")).toBe(true);
    expect(layout?.classList.contains("h-screen")).toBe(false);
    expect(main?.classList.contains("overflow-hidden")).toBe(true);
    expect(scroller?.classList.contains("overflow-y-auto")).toBe(true);
    expect(scroller?.classList.contains("h-full")).toBe(true);
    expect(container.querySelector("[data-settings-scroll-content]")).not.toBeNull();
    expect(container.querySelector("[data-settings-scroll-padding]")).not.toBeNull();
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
    expect(getSectionContent("general")?.firstElementChild?.textContent).toBe("Room general panel");
    expect(container.textContent).toContain("Room emoticons panel");
    expect(
      Array.from(container.querySelectorAll<HTMLElement>("[data-settings-section-id]")).map(
        (section) => section.dataset.settingsSectionId,
      ),
    ).toEqual([
      "general",
      "access",
      "emoticons",
      "soundboard",
      "notifications",
      "members",
      "roles",
      "security",
    ]);

    const { scrollTo } = setupScrollGeometry(scroller!, 600, 600);

    await act(async () => {
      getButton("Emoticons")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await vi.waitFor(() => {
        expect(scrollTo).toHaveBeenLastCalledWith({ behavior: "instant", top: 1_200 });
      });
    });

    expect(container.textContent).toContain("Room general panel");
    expect(getSectionHeader("general")).not.toBeNull();
    expect(getSectionHeader("emoticons")?.textContent).toContain("Emoticons");
    expect(getSectionDescription("emoticons")?.textContent).toContain(
      "Create and manage emoji packs stored in this room.",
    );
    expect(getButton("Emoticons")?.getAttribute("aria-current")).toBe("page");
    expect(scroller?.scrollTop).toBe(1_200);

    if (scroller) {
      await act(async () => {
        scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -600 }));
        scroller.scrollTop = 600;
        scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
        await new Promise((resolve) => window.setTimeout(resolve, 150));
      });
    }
    expect(getButton("Access")?.getAttribute("aria-current")).toBe("page");
  });

  it("snaps downward scroll within 96px smoothly to the next room settings section", async () => {
    vi.useFakeTimers();
    await act(async () => {
      root.render(createElement(RoomSettingsPage, { room: makeRoom(), onClose: vi.fn() }));
    });

    const scroller = container.querySelector<HTMLElement>("[data-scroll-container]")!;
    const { scrollTo } = setupScrollGeometry(scroller, 600, 600);

    await userScroll(scroller, 540);
    expect(scroller.scrollTop).toBe(600);
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 600, behavior: "instant" });
    expect(getButton("Access")?.getAttribute("aria-current")).toBe("page");
  });

  it("does not pull a downward overshoot back to a room settings section", async () => {
    vi.useFakeTimers();
    await act(async () => {
      root.render(createElement(RoomSettingsPage, { room: makeRoom(), onClose: vi.fn() }));
    });

    const scroller = container.querySelector<HTMLElement>("[data-scroll-container]")!;
    const { scrollTo } = setupScrollGeometry(scroller, 600, 600);

    await userScroll(scroller, 660);
    expect(scroller.scrollTop).toBe(660);
    expect(scrollTo).not.toHaveBeenCalled();
    expect(getButton("Access")?.getAttribute("aria-current")).toBe("page");
  });

  it("does not snap on upward scroll in room settings", async () => {
    vi.useFakeTimers();
    await act(async () => {
      root.render(createElement(RoomSettingsPage, { room: makeRoom(), onClose: vi.fn() }));
    });

    const scroller = container.querySelector<HTMLElement>("[data-scroll-container]")!;
    const { scrollTo } = setupScrollGeometry(scroller, 600, 600);

    await userScroll(scroller, 900);
    scrollTo.mockClear();
    await userScroll(scroller, 540);
    expect(scroller.scrollTop).toBe(540);
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it("uses instant scrolling when prefers-reduced-motion is enabled", async () => {
    vi.useFakeTimers();
    vi.spyOn(window, "matchMedia").mockReturnValue({ matches: true } as MediaQueryList);
    await act(async () => {
      root.render(createElement(RoomSettingsPage, { room: makeRoom(), onClose: vi.fn() }));
    });

    const scroller = container.querySelector<HTMLElement>("[data-scroll-container]")!;
    const { scrollTo } = setupScrollGeometry(scroller, 600, 600);

    await act(async () => {
      getButton("Emoticons")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 1_200, behavior: "instant" });

    scrollTo.mockClear();
    await userScroll(scroller, 1_740);
    expect(scroller.scrollTop).toBe(1_800);
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 1_800, behavior: "instant" });
  });

  it("renders bottom scroll padding sized for the final room settings section", async () => {
    vi.useFakeTimers();
    const observers = new Set<ResizeObserverCallback>();
    vi.stubGlobal("ResizeObserver", class {
      constructor(private callback: ResizeObserverCallback) { observers.add(callback); }
      observe() {}
      disconnect() { observers.delete(this.callback); }
    });
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => (
      window.setTimeout(() => callback(0), 16)
    ));
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(window.clearTimeout);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute("data-settings-scroll-content")) {
        return new DOMRect(0, 40, 800, 2_000);
      }
      if (this.dataset.settingsSectionId === "security") {
        return new DOMRect(0, 1_840, 800, 200);
      }
      return new DOMRect(0, 40, 800, 600);
    });

    await act(async () => {
      root.render(createElement(RoomSettingsPage, { room: makeRoom(), onClose: vi.fn() }));
    });

    const scroller = container.querySelector<HTMLElement>("[data-scroll-container]")!;
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 600 });

    await act(async () => {
      observers.forEach((callback) => callback([], {} as ResizeObserver));
      vi.advanceTimersByTime(32);
    });

    const padding = container.querySelector<HTMLElement>("[data-settings-scroll-padding]");
    expect(padding).not.toBeNull();
    expect(padding?.getAttribute("aria-hidden")).toBe("true");
    expect(padding?.style.height).toBe("400px");
  });

  it("shows Access Requests right after Members without duplication, accepts cleanly with single post-accept reloads, and hides when cleared", async () => {
    roomBridgeMocks.getRoomKnockRequests
      .mockResolvedValueOnce(makePendingKnockRequests())
      .mockResolvedValue({
        can_accept: true,
        can_ban: true,
        can_decline: true,
        requests: [],
      });

    await act(async () => {
      root.render(createElement(RoomSettingsPage, { room: makeRoom(), onClose: vi.fn() }));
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
      "access",
      "emoticons",
      "soundboard",
      "notifications",
      "members",
      "access-requests",
      "roles",
      "security",
    ]);

    const accessRequestsContent = getSectionContent("access-requests")!;
    const membersContent = getSectionContent("members")!;
    expect(accessRequestsContent.textContent).toContain("Alice");
    expect(accessRequestsContent.textContent).toContain("@alice:example.org");
    expect(accessRequestsContent.textContent).toContain("Please let me join");
    expect(membersContent.textContent).not.toContain("Please let me join");
    expect((container.textContent ?? "").split("Please let me join").length - 1).toBe(1);

    const initialKnockCalls = roomBridgeMocks.getRoomKnockRequests.mock.calls.length;
    const initialMembersCalls = roomBridgeMocks.getRoomMembers.mock.calls.length;

    const acceptBtn = accessRequestsContent.querySelector<HTMLButtonElement>(
      'button[aria-label="Accept request"]',
    )!;
    await act(async () => {
      acceptBtn.click();
    });

    await vi.waitFor(() => {
      expect(roomBridgeMocks.acceptKnockRequest).toHaveBeenCalledWith(
        "client-1",
        "!room:example.org",
        "@alice:example.org",
      );
      expect(getButton("Access Requests")).toBeNull();
    });

    expect(container.querySelector('[data-settings-section-id="access-requests"]')).toBeNull();
    expect(fetchRoomsMock).toHaveBeenCalledTimes(1);
    expect(fetchRoomsMock).toHaveBeenCalledWith("client-1");
    expect(roomBridgeMocks.getRoomKnockRequests).toHaveBeenCalledTimes(initialKnockCalls + 1);
    expect(roomBridgeMocks.getRoomMembers).toHaveBeenCalledTimes(initialMembersCalls + 1);
  });

  it("shows Access Requests with Retry on non-direct room load error and hides errors on direct rooms", async () => {
    roomBridgeMocks.getRoomKnockRequests
      .mockRejectedValueOnce(new Error("Room knock lookup failed"))
      .mockResolvedValueOnce(makePendingKnockRequests());

    await act(async () => {
      root.render(
        createElement(RoomSettingsPage, { room: makeRoom({ is_direct: false }), onClose: vi.fn() }),
      );
    });

    await vi.waitFor(() => {
      expect(getButton("Access Requests")).not.toBeNull();
    });

    const section = getSectionContent("access-requests")!;
    const alert = section.querySelector<HTMLElement>('[role="alert"]');
    expect(alert?.textContent).toContain("Room knock lookup failed");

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

    // Direct rooms hide load errors.
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    roomBridgeMocks.getRoomKnockRequests.mockRejectedValue(new Error("Direct room knock failed"));

    await act(async () => {
      root.render(
        createElement(RoomSettingsPage, { room: makeRoom({ is_direct: true }), onClose: vi.fn() }),
      );
    });

    await vi.waitFor(() => {
      expect(roomBridgeMocks.getRoomKnockRequests).toHaveBeenCalled();
    });
    expect(getButton("Access Requests")).toBeNull();
    expect(container.querySelector('[data-settings-section-id="access-requests"]')).toBeNull();
  });

  it("refreshes room knock requests on matching RoomUpdated events and ignores other rooms or clients", async () => {
    roomBridgeMocks.getRoomKnockRequests
      .mockResolvedValueOnce({
        can_accept: true,
        can_ban: true,
        can_decline: true,
        requests: [],
      })
      .mockResolvedValueOnce(makePendingKnockRequests());

    await act(async () => {
      root.render(createElement(RoomSettingsPage, { room: makeRoom(), onClose: vi.fn() }));
    });

    expect(getButton("Access Requests")).toBeNull();
    const initialKnockCalls = roomBridgeMocks.getRoomKnockRequests.mock.calls.length;

    // Unrelated room and unrelated client should be ignored.
    await act(async () => {
      for (const listener of coreEventListeners) {
        listener({
          domain: "RoomUpdated",
          payload: { client_id: "client-1", room_id: "!other:example.org" },
        });
        listener({
          domain: "RoomUpdated",
          payload: { client_id: "client-2", room_id: "!room:example.org" },
        });
      }
    });
    expect(roomBridgeMocks.getRoomKnockRequests).toHaveBeenCalledTimes(initialKnockCalls);
    expect(getButton("Access Requests")).toBeNull();

    // Matching room event triggers reload and reveals Access Requests.
    await act(async () => {
      for (const listener of coreEventListeners) {
        listener({
          domain: "RoomUpdated",
          payload: { client_id: "client-1", room_id: "!room:example.org" },
        });
      }
    });

    await vi.waitFor(() => {
      expect(roomBridgeMocks.getRoomKnockRequests).toHaveBeenCalledTimes(initialKnockCalls + 1);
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

  function setupScrollGeometry(
    scroller: HTMLElement,
    sectionHeight: number,
    clientHeight: number,
  ) {
    const sections = Array.from(
      scroller.querySelectorAll<HTMLElement>("[data-settings-section-id]"),
    );
    const positions = Object.fromEntries(
      sections.map((section, index) => [section.dataset.settingsSectionId ?? "", index * sectionHeight]),
    );
    Object.defineProperties(scroller, {
      clientHeight: { configurable: true, value: clientHeight },
      scrollHeight: { configurable: true, value: sections.length * sectionHeight },
    });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this === scroller) {
        return new DOMRect(0, 40, 800, clientHeight);
      }
      if (this.dataset.settingsSectionId) {
        const top = (positions[this.dataset.settingsSectionId] ?? 0) - scroller.scrollTop;
        return new DOMRect(0, 40 + top, 800, sectionHeight);
      }
      return new DOMRect(0, 40, 800, sectionHeight);
    });
    const scrollTo = vi.spyOn(scroller, "scrollTo").mockImplementation(function (
      this: HTMLElement,
      options?: ScrollToOptions | number,
    ) {
      if (typeof options === "object") this.scrollTop = options.top ?? 0;
      this.dispatchEvent(new Event("scroll"));
    });
    return { scrollTo };
  }

  async function userScroll(scroller: HTMLElement, top: number) {
    await act(async () => {
      scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: top - scroller.scrollTop }));
      scroller.scrollTop = top;
      scroller.dispatchEvent(new Event("scroll"));
    });
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
  }
});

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

function makeRoom(overrides: Partial<RoomSummary> = {}): RoomSummary {
  return {
    client_id: "client-1",
    room_id: "!room:example.org",
    display_name: "Room name",
    avatar_url: null,
    topic: null,
    permalink: null,
    room_version: "10",
    upgrade: {
      predecessor_room_id: null,
      successor_reason: null,
      successor_room_id: null,
    },
    room_type: RoomType.Default,
    membership: "Joined",
    is_encrypted: false,
    is_direct: false,
    invite_sender_id: null,
    can_invite: true,
    unread_count: 0,
    highlight_count: 0,
    last_event_timestamp: null,
    last_event_preview: null,
    push_rule: "Notify",
    member_count: 2,
    ...overrides,
  };
}
