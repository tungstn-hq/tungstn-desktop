// @vitest-environment happy-dom

import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RoomType, type RoomSummary } from "@/core/types";
import { RoomSettingsPage } from "./room-settings-page";

const roomBridgeMocks = vi.hoisted(() => ({
  getRoomBridgeState: vi.fn(),
  getRoomAccessSettings: vi.fn(),
  getRoomKnockRequests: vi.fn(),
  getRoomPollHistoryState: vi.fn(),
  getRoomPermissions: vi.fn(),
  getRoomVersionsCapability: vi.fn(),
}));

const preferenceBridgeMocks = vi.hoisted(() => ({
  getPreference: vi.fn(),
  setPreference: vi.fn(),
}));

vi.mock("@/core/bridge/rooms", async () => {
  const actual = await vi.importActual<typeof import("@/core/bridge/rooms")>(
    "@/core/bridge/rooms",
  );
  return {
    ...actual,
    getRoomAccessSettings: () => roomBridgeMocks.getRoomAccessSettings(),
    getRoomBridgeState: () => roomBridgeMocks.getRoomBridgeState(),
    getRoomKnockRequests: () => roomBridgeMocks.getRoomKnockRequests(),
    getRoomPollHistoryState: () => roomBridgeMocks.getRoomPollHistoryState(),
    getRoomPermissions: () => roomBridgeMocks.getRoomPermissions(),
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

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    roomBridgeMocks.getRoomPermissions.mockReset();
    roomBridgeMocks.getRoomAccessSettings.mockReset();
    roomBridgeMocks.getRoomBridgeState.mockReset();
    roomBridgeMocks.getRoomKnockRequests.mockReset();
    roomBridgeMocks.getRoomPollHistoryState.mockReset();
    roomBridgeMocks.getRoomVersionsCapability.mockReset();
    preferenceBridgeMocks.getPreference.mockReset();
    preferenceBridgeMocks.setPreference.mockReset();
    roomBridgeMocks.getRoomPermissions.mockResolvedValue(null);
    roomBridgeMocks.getRoomAccessSettings.mockResolvedValue(null);
    roomBridgeMocks.getRoomBridgeState.mockResolvedValue({ events: [] });
    roomBridgeMocks.getRoomKnockRequests.mockResolvedValue({
      can_accept: false,
      can_ban: false,
      can_decline: false,
      requests: [],
    });
    roomBridgeMocks.getRoomPollHistoryState.mockResolvedValue({
      is_supported: false,
      polls: [],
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
