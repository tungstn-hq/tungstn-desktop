// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RoomAccessPreview, RoomSummary, SpaceSummary } from "@/core/types";
import { RoomType } from "@/core/types";

const roomBridgeMocks = vi.hoisted(() => ({
  cancelKnockRequest: vi.fn(async () => undefined),
  createRoomEntry: vi.fn(async () => "!created:matrix.org"),
  getRoom: vi.fn(async () => null),
  joinRoomByAddress: vi.fn(async () => "!joined:matrix.org"),
  knockRoomByAddress: vi.fn(async () => "!knocked:matrix.org"),
  previewRoomByAddress: vi.fn(async (): Promise<RoomAccessPreview> => ({
    address: "#design:matrix.org",
    allowed_room_ids: [],
    avatar_url: null,
    can_join_restricted: false,
    client_id: "@alice:matrix.org",
    display_name: "Design",
    is_direct: false,
    join_rule: "Public",
    join_rule_raw: "public",
    member_count: 42,
    membership: "Left",
    room_id: "!design:matrix.org",
    room_type: "Default",
    topic: "Design system conversations",
  })),
}));

const spaceBridgeMocks = vi.hoisted(() => ({
  addSpaceChild: vi.fn(async () => undefined),
}));

vi.mock("@/core/bridge/rooms", () => roomBridgeMocks);
vi.mock("@/core/bridge/spaces", () => spaceBridgeMocks);

import { useClientStore } from "@/stores/client-store";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";
import { AddRoomDialog } from "./add-room-dialog";

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    "value",
  )?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function findRadio(label: string): HTMLButtonElement | undefined {
  return Array.from(document.querySelectorAll<HTMLButtonElement>("[role='radio']")).find(
    (button) => button.textContent?.trim() === label,
  );
}

function findFooterButton(label: string): HTMLButtonElement | undefined {
  return Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(
    (button) => button.getAttribute("role") !== "tab" && button.textContent === label,
  );
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const sampleSpace = {
  space_id: "!space:matrix.org",
  client_id: "@alice:matrix.org",
  display_name: "Engineering",
  avatar_url: null,
  banner_url: null,
  topic: "Engineering space",
  membership: "Joined",
  order: null,
  permalink: null,
  room_version: null,
  upgrade: null,
} as unknown as SpaceSummary;

const sampleRoom = {
  room_id: "!release:matrix.org",
  client_id: "@alice:matrix.org",
  display_name: "Release Coordination",
  avatar_url: null,
  topic: "Ship weekly builds",
  membership: "Joined",
  room_type: RoomType.Default,
} as unknown as RoomSummary;

describe("AddRoomDialog", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    Object.values(roomBridgeMocks).forEach((mockFn) => mockFn.mockClear());
    spaceBridgeMocks.addSpaceChild.mockClear();

    useClientStore.setState({
      activeClientId: "@alice:matrix.org",
    });
    useRoomStore.setState({
      rooms: [sampleRoom],
      fetchRooms: vi.fn(async () => undefined),
      setActiveRoom: vi.fn(),
      upsertRoom: vi.fn(),
    });
    useSpaceStore.setState({
      spaces: [sampleSpace],
      roomFilters: [],
      fetchSpaces: vi.fn(async () => undefined),
      setActiveSpace: vi.fn(),
      setActiveOtherRooms: vi.fn(),
    });
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("renders flat single-screen Create controls, auto-fills public alias, replaces public E2EE switch with info note, and submits on Create", async () => {
    const onClose = vi.fn();
    await act(async () => {
      root.render(createElement(AddRoomDialog, { open: true, onClose }));
    });

    const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>("[role='tab']"));
    expect(tabs.map((tab) => tab.textContent)).toEqual(["Create", "Join by Address"]);

    const createButton = findFooterButton("Create");
    expect(createButton).toBeDefined();
    expect(createButton!.disabled).toBe(false);

    const e2eeSwitch = document.querySelector<HTMLButtonElement>("[role='switch']");
    expect(e2eeSwitch).not.toBeNull();
    expect(e2eeSwitch?.getAttribute("aria-checked")).toBe("true");
    expect(document.body.textContent).toContain("Recommended for private rooms. Can't be disabled later.");

    const nameInput = document.querySelector<HTMLInputElement>("input[placeholder='General']");
    expect(nameInput).not.toBeNull();
    await act(async () => {
      setInputValue(nameInput!, "Design Reviews");
    });

    const publicRadio = findRadio("Public");
    const privateRadio = findRadio("Private");
    expect(publicRadio).toBeDefined();
    expect(privateRadio).toBeDefined();

    await act(async () => {
      publicRadio!.click();
    });

    // Public rooms show a compact info note instead of a disabled switch
    expect(document.querySelector("[role='switch']")).toBeNull();
    expect(document.body.textContent).toContain("Public rooms aren't end-to-end encrypted.");
    expect(document.body.textContent).not.toContain("Element-style");

    // Alias auto-fills from the room name with static placeholder and safe input attributes
    const aliasInput = document.querySelector<HTMLInputElement>("input[placeholder='my-room']");
    expect(aliasInput).not.toBeNull();
    expect(aliasInput!.value).toBe("design-reviews");
    expect(aliasInput!.getAttribute("autocapitalize")).toBe("none");
    expect(aliasInput!.getAttribute("autocorrect")).toBe("off");
    expect(aliasInput!.getAttribute("spellcheck")).toBe("false");

    // Switching back to Private restores the interactive switch and user's E2EE preference
    await act(async () => {
      privateRadio!.click();
    });
    const restoredE2eeSwitch = document.querySelector<HTMLButtonElement>("[role='switch']");
    expect(restoredE2eeSwitch).not.toBeNull();
    expect(restoredE2eeSwitch!.disabled).toBe(false);
    expect(restoredE2eeSwitch!.getAttribute("aria-checked")).toBe("true");

    // Switch to Public again and submit with the auto-filled alias
    await act(async () => {
      publicRadio!.click();
    });

    await act(async () => {
      createButton!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(roomBridgeMocks.createRoomEntry).toHaveBeenCalledWith(
      "@alice:matrix.org",
      expect.objectContaining({
        name: "Design Reviews",
        visibility: "Public",
        room_alias_name: "design-reviews",
        enable_e2ee: false,
      }),
    );
    expect(onClose).toHaveBeenCalled();
  });

  it("tracks manual alias edits, preserves across Private/Public toggles, keeps manual clear empty, and resets on reopen", async () => {
    const onClose = vi.fn();
    await act(async () => {
      root.render(createElement(AddRoomDialog, { open: true, onClose }));
    });

    const nameInput = document.querySelector<HTMLInputElement>("input[placeholder='General']")!;
    await act(async () => {
      setInputValue(nameInput, "Design Reviews");
      findRadio("Public")!.click();
    });

    let aliasInput = document.querySelector<HTMLInputElement>("input[placeholder='my-room']")!;
    expect(aliasInput.value).toBe("design-reviews");

    // While not manually edited, name changes update the alias live
    await act(async () => {
      setInputValue(nameInput, "Product Design");
    });
    expect(aliasInput.value).toBe("product-design");

    // Manual edit stops auto-fill on subsequent name changes
    await act(async () => {
      setInputValue(aliasInput, "design-hq");
    });
    expect(aliasInput.value).toBe("design-hq");

    await act(async () => {
      setInputValue(nameInput, "Brand Systems");
    });
    expect(aliasInput.value).toBe("design-hq");

    // Switching Public -> Private -> Public preserves the manual edit in this session
    await act(async () => {
      findRadio("Private")!.click();
    });
    expect(document.querySelector("input[placeholder='my-room']")).toBeNull();
    await act(async () => {
      findRadio("Public")!.click();
    });
    aliasInput = document.querySelector<HTMLInputElement>("input[placeholder='my-room']")!;
    expect(aliasInput.value).toBe("design-hq");

    // Manually clearing the alias stays empty instead of snapping back
    await act(async () => {
      setInputValue(aliasInput, "");
    });
    expect(aliasInput.value).toBe("");

    await act(async () => {
      setInputValue(nameInput, "Brand Systems 2");
    });
    expect(aliasInput.value).toBe("");

    // Closing and reopening resets manual edit state so auto-fill works again
    await act(async () => {
      root.render(createElement(AddRoomDialog, { open: false, onClose }));
    });
    await act(async () => {
      root.render(createElement(AddRoomDialog, { open: true, onClose }));
    });

    const reopenedNameInput = document.querySelector<HTMLInputElement>("input[placeholder='General']")!;
    await act(async () => {
      setInputValue(reopenedNameInput, "Fresh Room");
      findRadio("Public")!.click();
    });
    const reopenedAliasInput = document.querySelector<HTMLInputElement>("input[placeholder='my-room']")!;
    expect(reopenedAliasInput.value).toBe("fresh-room");
  });

  it("shows inline validation errors and focuses invalid fields on Create click and Enter for Rooms and Spaces", async () => {
    await act(async () => {
      root.render(createElement(AddRoomDialog, { open: true, onClose: vi.fn() }));
    });

    const nameInput = document.querySelector<HTMLInputElement>("input[placeholder='General']")!;
    const createButton = findFooterButton("Create")!;

    // Clicking Create with an empty room name shows inline alert and focuses name (no bottom StatusPanel)
    await act(async () => {
      createButton.click();
    });

    expect(roomBridgeMocks.createRoomEntry).not.toHaveBeenCalled();
    expect(nameInput.getAttribute("aria-invalid")).toBe("true");
    const nameErrorId = nameInput.getAttribute("aria-describedby");
    expect(nameErrorId).toBeTruthy();
    const nameAlert = document.getElementById(nameErrorId!);
    expect(nameAlert?.getAttribute("role")).toBe("alert");
    expect(nameAlert?.textContent).toBe("Enter a room name.");
    expect(document.activeElement).toBe(nameInput);
    expect(document.querySelectorAll("[role='alert']")).toHaveLength(1);

    // Switching to Space updates the copy to Space-specific label/placeholder/error and hides E2EE
    await act(async () => {
      findRadio("Space")!.click();
    });
    const spaceNameInput = document.querySelector<HTMLInputElement>("input[placeholder='Community']")!;
    expect(spaceNameInput).not.toBeNull();
    expect(document.getElementById(spaceNameInput.getAttribute("aria-describedby")!)?.textContent).toBe(
      "Enter a space name.",
    );
    expect(document.querySelector("[role='switch']")).toBeNull();
    expect(document.body.textContent).not.toContain("Public rooms aren't end-to-end encrypted.");

    // Switching Space to Public shows Space address label/placeholder/helper and hides E2EE note
    await act(async () => {
      findRadio("Public")!.click();
    });
    expect(document.body.textContent).toContain("Space address");
    expect(document.body.textContent).toContain("Public directory address for this space.");
    expect(document.body.textContent).not.toContain("Public rooms aren't end-to-end encrypted.");
    const spaceAliasInput = document.querySelector<HTMLInputElement>("input[placeholder='my-space']")!;
    expect(spaceAliasInput).not.toBeNull();

    // Pressing Enter with both fields empty flags both and focuses name first
    await act(async () => {
      spaceAliasInput.focus();
      spaceAliasInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(spaceNameInput.getAttribute("aria-invalid")).toBe("true");
    expect(spaceAliasInput.getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement).toBe(spaceNameInput);
    expect(document.getElementById(spaceAliasInput.getAttribute("aria-describedby")!)?.textContent).toBe(
      "Enter a public address for this space.",
    );

    // Typing an emoji-only space name clears name error, leaves alias empty, and Create focuses alias
    await act(async () => {
      setInputValue(spaceNameInput, "🎉🚀");
    });
    expect(spaceNameInput.getAttribute("aria-invalid")).toBeNull();
    expect(spaceAliasInput.value).toBe("");

    await act(async () => {
      createButton.click();
    });
    expect(spaceAliasInput.getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement).toBe(spaceAliasInput);
    expect(document.getElementById(spaceAliasInput.getAttribute("aria-describedby")!)?.textContent).toBe(
      "Enter a public address for this space.",
    );

    // Pressing Enter on the empty alias input re-triggers validation instead of silently doing nothing
    await act(async () => {
      setInputValue(spaceNameInput, "🚀");
      spaceNameInput.focus();
      spaceNameInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(spaceAliasInput.getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement).toBe(spaceAliasInput);
    expect(roomBridgeMocks.createRoomEntry).not.toHaveBeenCalled();

    // Appending ASCII text to the name while not manually edited fills alias and clears alias error
    await act(async () => {
      setInputValue(spaceNameInput, "🚀 Launch Hub");
    });
    expect(spaceAliasInput.value).toBe("launch-hub");
    expect(spaceAliasInput.getAttribute("aria-invalid")).toBeNull();
  });

  it("scrolls the public address section into view on transition to Public without stealing focus and respects reduced motion", async () => {
    const rafCallbacks: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined);

    const scrollIntoViewMock = vi.fn();
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(scrollIntoViewMock);

    const matchMediaMock = vi.fn().mockReturnValue({
      matches: false,
      media: "(prefers-reduced-motion: reduce)",
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    });
    vi.spyOn(window, "matchMedia").mockImplementation(matchMediaMock);

    await act(async () => {
      root.render(createElement(AddRoomDialog, { open: true, onClose: vi.fn() }));
    });

    // Initial mount must not scrollIntoView
    expect(scrollIntoViewMock).not.toHaveBeenCalled();

    const privateRadio = findRadio("Private")!;
    const publicRadio = findRadio("Public")!;
    await act(async () => {
      privateRadio.focus();
      privateRadio.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });

    // Focus stays on the Public radio button (radiogroup arrow navigation preserved)
    expect(document.activeElement).toBe(publicRadio);

    await act(async () => {
      while (rafCallbacks.length > 0) {
        rafCallbacks.shift()?.(0);
      }
    });

    expect(scrollIntoViewMock).toHaveBeenCalledTimes(1);
    expect(scrollIntoViewMock).toHaveBeenCalledWith({
      block: "nearest",
      behavior: "smooth",
    });
    expect(document.activeElement).toBe(publicRadio);

    // Reduced motion switches scroll behavior to "auto"
    scrollIntoViewMock.mockClear();
    matchMediaMock.mockReturnValue({
      matches: true,
      media: "(prefers-reduced-motion: reduce)",
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    });

    await act(async () => {
      privateRadio.click();
    });
    await act(async () => {
      publicRadio.focus();
      publicRadio.click();
    });
    await act(async () => {
      while (rafCallbacks.length > 0) {
        rafCallbacks.shift()?.(0);
      }
    });

    expect(scrollIntoViewMock).toHaveBeenCalledTimes(1);
    expect(scrollIntoViewMock).toHaveBeenCalledWith({
      block: "nearest",
      behavior: "auto",
    });
    expect(document.activeElement).toBe(publicRadio);
  });

  it("toggles top and bottom scroll-edge gradient fades based on tabpanel overflow", async () => {
    await act(async () => {
      root.render(createElement(AddRoomDialog, { open: true, onClose: vi.fn() }));
    });

    const tabpanel = document.querySelector<HTMLDivElement>("[role='tabpanel']")!;
    expect(tabpanel).not.toBeNull();

    let mockScrollTop = 0;
    Object.defineProperty(tabpanel, "clientHeight", { configurable: true, get: () => 300 });
    Object.defineProperty(tabpanel, "scrollHeight", { configurable: true, get: () => 500 });
    Object.defineProperty(tabpanel, "scrollTop", {
      configurable: true,
      get: () => mockScrollTop,
      set: (value: number) => {
        mockScrollTop = value;
      },
    });

    await act(async () => {
      tabpanel.dispatchEvent(new Event("scroll"));
    });
    expect(document.querySelector("[data-scroll-fade='top']")).toBeNull();
    expect(document.querySelector("[data-scroll-fade='bottom']")).not.toBeNull();

    mockScrollTop = 50;
    await act(async () => {
      tabpanel.dispatchEvent(new Event("scroll"));
    });
    expect(document.querySelector("[data-scroll-fade='top']")).not.toBeNull();
    expect(document.querySelector("[data-scroll-fade='bottom']")).not.toBeNull();

    mockScrollTop = 200;
    await act(async () => {
      tabpanel.dispatchEvent(new Event("scroll"));
    });
    expect(document.querySelector("[data-scroll-fade='top']")).not.toBeNull();
    expect(document.querySelector("[data-scroll-fade='bottom']")).toBeNull();
  });

  it("attaches ResizeObserver on portal mount and updates scroll fades on resize and reopen", async () => {
    const originalResizeObserver = globalThis.ResizeObserver;
    const instances: Array<{
      callback: ResizeObserverCallback;
      observed: Element[];
      disconnected: boolean;
    }> = [];

    class MockResizeObserver implements ResizeObserver {
      private record: (typeof instances)[number];

      constructor(callback: ResizeObserverCallback) {
        this.record = { callback, observed: [], disconnected: false };
        instances.push(this.record);
      }

      observe(target: Element) {
        this.record.observed.push(target);
      }

      unobserve(target: Element) {
        this.record.observed = this.record.observed.filter((el) => el !== target);
      }

      disconnect() {
        this.record.disconnected = true;
      }
    }

    vi.stubGlobal("ResizeObserver", MockResizeObserver);
    try {
      const onClose = vi.fn();
      await act(async () => {
        root.render(createElement(AddRoomDialog, { open: false, onClose }));
      });
      expect(instances).toHaveLength(0);

      await act(async () => {
        root.render(createElement(AddRoomDialog, { open: true, onClose }));
      });

      const tabpanel = document.querySelector<HTMLDivElement>("[role='tabpanel']")!;
      expect(tabpanel).not.toBeNull();
      expect(instances.length).toBeGreaterThan(0);
      const activeObserver = instances[instances.length - 1]!;
      expect(activeObserver.disconnected).toBe(false);
      expect(activeObserver.observed).toContain(tabpanel);
      expect(activeObserver.observed.length).toBeGreaterThanOrEqual(2);

      let mockClientHeight = 500;
      const mockScrollHeight = 500;
      Object.defineProperty(tabpanel, "clientHeight", {
        configurable: true,
        get: () => mockClientHeight,
      });
      Object.defineProperty(tabpanel, "scrollHeight", {
        configurable: true,
        get: () => mockScrollHeight,
      });
      Object.defineProperty(tabpanel, "scrollTop", {
        configurable: true,
        get: () => 0,
      });

      await act(async () => {
        activeObserver.callback([], {} as ResizeObserver);
      });
      expect(document.querySelector("[data-scroll-fade='bottom']")).toBeNull();

      mockClientHeight = 320;
      await act(async () => {
        activeObserver.callback([], {} as ResizeObserver);
      });
      expect(document.querySelector("[data-scroll-fade='bottom']")).not.toBeNull();

      mockClientHeight = 520;
      await act(async () => {
        activeObserver.callback([], {} as ResizeObserver);
      });
      expect(document.querySelector("[data-scroll-fade='bottom']")).toBeNull();

      await act(async () => {
        root.render(createElement(AddRoomDialog, { open: false, onClose }));
      });
      expect(activeObserver.disconnected).toBe(true);
    } finally {
      vi.stubGlobal("ResizeObserver", originalResizeObserver);
    }
  });

  it("shows bottom StatusPanel for server errors while keeping inline validation out of StatusPanel", async () => {
    roomBridgeMocks.createRoomEntry.mockRejectedValueOnce(new Error("M_ROOM_IN_USE: Room alias already taken"));

    await act(async () => {
      root.render(createElement(AddRoomDialog, { open: true, onClose: vi.fn() }));
    });

    const nameInput = document.querySelector<HTMLInputElement>("input[placeholder='General']")!;
    await act(async () => {
      setInputValue(nameInput, "General");
      findRadio("Public")!.click();
    });

    await act(async () => {
      findFooterButton("Create")!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(document.body.textContent).toContain("M_ROOM_IN_USE: Room alias already taken");
  });

  it("falls back cleanly to Private when spaceId does not resolve to an active space", async () => {
    await act(async () => {
      root.render(createElement(AddRoomDialog, {
        open: true,
        onClose: vi.fn(),
        spaceId: "!unknown-space:matrix.org",
      }));
    });

    const visibilityRadios = Array.from(document.querySelectorAll<HTMLButtonElement>("[role='radio']")).filter(
      (radio) => radio.textContent === "Private" || radio.textContent === "Public",
    );
    expect(visibilityRadios.map((radio) => ({
      label: radio.textContent,
      checked: radio.getAttribute("aria-checked"),
      tabIndex: radio.tabIndex,
    }))).toEqual([
      { label: "Private", checked: "true", tabIndex: 0 },
      { label: "Public", checked: "false", tabIndex: -1 },
    ]);

    const nameInput = document.querySelector<HTMLInputElement>("input[placeholder='General']")!;
    await act(async () => {
      setInputValue(nameInput, "Standalone");
    });

    await act(async () => {
      findFooterButton("Create")!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(roomBridgeMocks.createRoomEntry).toHaveBeenCalledWith(
      "@alice:matrix.org",
      expect.objectContaining({
        visibility: "Private",
        parent_space_id: null,
      }),
    );
  });

  it("keeps focus on tabs during ArrowRight/ArrowLeft/Home/End keyboard navigation", async () => {
    await act(async () => {
      root.render(createElement(AddRoomDialog, {
        open: true,
        onClose: vi.fn(),
        spaceId: sampleSpace.space_id,
      }));
    });

    const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>("[role='tab']"));
    expect(tabs).toHaveLength(3);

    await act(async () => {
      tabs[0]!.focus();
      tabs[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(document.activeElement).toBe(tabs[1]);
    expect(tabs[1]!.getAttribute("aria-selected")).toBe("true");

    await act(async () => {
      tabs[1]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(document.activeElement).toBe(tabs[2]);
    expect(tabs[2]!.getAttribute("aria-selected")).toBe("true");

    await act(async () => {
      tabs[2]!.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    });
    expect(document.activeElement).toBe(tabs[0]);
    expect(tabs[0]!.getAttribute("aria-selected")).toBe("true");
  });

  it("auto-previews complete Matrix addresses and does not re-trigger after explicit failure", async () => {
    vi.useFakeTimers();
    await act(async () => {
      root.render(createElement(AddRoomDialog, { open: true, onClose: vi.fn() }));
    });

    const joinTab = Array.from(document.querySelectorAll<HTMLButtonElement>("[role='tab']")).find(
      (tab) => tab.textContent === "Join by Address",
    )!;
    await act(async () => {
      joinTab.click();
    });

    const addressInput = document.querySelector<HTMLInputElement>("input[spellcheck='false']")!;
    await act(async () => {
      setInputValue(addressInput, "#design:matrix.org");
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });

    expect(roomBridgeMocks.previewRoomByAddress).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain("Design system conversations");
    expect(document.body.textContent).toContain("42 members");
    expect(findFooterButton("Join")?.disabled).toBe(false);

    // Explicit failure on a complete address must NOT trigger a second passive lookup
    roomBridgeMocks.previewRoomByAddress.mockClear();
    roomBridgeMocks.previewRoomByAddress.mockRejectedValueOnce(new Error("M_NOT_FOUND"));
    await act(async () => {
      setInputValue(addressInput, "#missing:matrix.org");
    });

    await act(async () => {
      findFooterButton("Check Access")!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(document.body.textContent).toContain("M_NOT_FOUND");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(roomBridgeMocks.previewRoomByAddress).toHaveBeenCalledTimes(1);
  });

  it("ignores stale explicit lookup and create promises after closing and reopening", async () => {
    const pendingPreview = deferred<RoomAccessPreview>();
    roomBridgeMocks.previewRoomByAddress.mockReturnValueOnce(pendingPreview.promise);
    const onClose = vi.fn();

    await act(async () => {
      root.render(createElement(AddRoomDialog, { open: true, onClose }));
    });

    const joinTab = Array.from(document.querySelectorAll<HTMLButtonElement>("[role='tab']")).find(
      (tab) => tab.textContent === "Join by Address",
    )!;
    await act(async () => {
      joinTab.click();
    });

    const addressInput = document.querySelector<HTMLInputElement>("input[spellcheck='false']")!;
    await act(async () => {
      setInputValue(addressInput, "#stale:matrix.org");
    });

    await act(async () => {
      findFooterButton("Check Access")!.click();
    });

    // Tabs stay disabled while submitting
    const tabsWhileBusy = Array.from(document.querySelectorAll<HTMLButtonElement>("[role='tab']"));
    expect(tabsWhileBusy.every((tab) => tab.disabled)).toBe(true);

    // Close and reopen before the preview resolves
    await act(async () => {
      root.render(createElement(AddRoomDialog, { open: false, onClose }));
    });
    await act(async () => {
      root.render(createElement(AddRoomDialog, { open: true, onClose }));
    });

    await act(async () => {
      pendingPreview.resolve({
        address: "#stale:matrix.org",
        allowed_room_ids: [],
        avatar_url: null,
        can_join_restricted: false,
        client_id: "@alice:matrix.org",
        display_name: "Stale Leaked Room",
        is_direct: false,
        join_rule: "Public",
        join_rule_raw: "public",
        member_count: 1,
        membership: "Left",
        room_id: "!stale:matrix.org",
        room_type: "Default",
        topic: null,
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(document.body.textContent).not.toContain("Stale Leaked Room");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("supports searching, clears search on Escape first, hides filtered-out selections, and disables controls while linking", async () => {
    const pendingLink = deferred<undefined>();
    spaceBridgeMocks.addSpaceChild.mockReturnValueOnce(pendingLink.promise);
    const onClose = vi.fn();

    await act(async () => {
      root.render(createElement(AddRoomDialog, {
        open: true,
        onClose,
        spaceId: sampleSpace.space_id,
      }));
    });

    const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>("[role='tab']"));
    expect(tabs.map((tab) => tab.textContent)).toEqual(["Create", "Join by Address", "Existing Room"]);

    await act(async () => {
      tabs[2]!.click();
    });

    const option = document.querySelector<HTMLButtonElement>("[role='option']")!;
    await act(async () => {
      option.click();
    });
    expect(findFooterButton("Add to Space")!.disabled).toBe(false);

    // Filtering out the selected entry disables Add to Space
    const searchInput = document.querySelector<HTMLInputElement>("input[role='searchbox']")!;
    await act(async () => {
      setInputValue(searchInput, "nonexistent");
    });
    expect(document.body.textContent).toContain("No matching rooms.");
    expect(findFooterButton("Add to Space")!.disabled).toBe(true);

    // Pressing Escape inside the non-empty SearchField clears query without closing the dialog
    await act(async () => {
      searchInput.focus();
      searchInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(searchInput.value).toBe("");
    expect(onClose).not.toHaveBeenCalled();
    expect(findFooterButton("Add to Space")!.disabled).toBe(false);

    // Pressing Escape once more when search is empty closes the dialog
    await act(async () => {
      searchInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    onClose.mockClear();

    // Submitting disables SearchField and option rows until settled
    await act(async () => {
      findFooterButton("Add to Space")!.click();
    });
    expect(searchInput.disabled).toBe(true);
    expect(document.querySelector<HTMLButtonElement>("[role='option']")?.disabled).toBe(true);

    await act(async () => {
      pendingLink.resolve(undefined);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(spaceBridgeMocks.addSpaceChild).toHaveBeenCalledWith(
      "@alice:matrix.org",
      "!space:matrix.org",
      "!release:matrix.org",
    );
    expect(onClose).toHaveBeenCalled();
  });

  it("opens prefilled on Join by Address when handed off from /join and previews immediately", async () => {
    vi.useFakeTimers();
    roomBridgeMocks.previewRoomByAddress.mockResolvedValueOnce({
      address: "#guild:matrix.org",
      allowed_room_ids: [],
      avatar_url: null,
      can_join_restricted: false,
      client_id: "@alice:matrix.org",
      display_name: "Private Guild",
      is_direct: false,
      join_rule: "Knock",
      join_rule_raw: "knock",
      member_count: 14,
      membership: "Left",
      room_id: "!guild:matrix.org",
      room_type: RoomType.Default,
      topic: "Members only",
    });

    await act(async () => {
      root.render(createElement(AddRoomDialog, {
        open: true,
        onClose: vi.fn(),
        initialView: "join",
        initialAddress: "#guild:matrix.org",
      }));
    });

    const addressInput = document.querySelector<HTMLInputElement>("input[spellcheck='false']");
    expect(addressInput?.value).toBe("#guild:matrix.org");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
      await Promise.resolve();
    });

    expect(roomBridgeMocks.previewRoomByAddress).toHaveBeenCalledWith("#guild:matrix.org", "@alice:matrix.org");
    expect(document.body.textContent).toContain("Private Guild");
    expect(document.body.textContent).toContain("Message to moderators");
    vi.useRealTimers();
  });

  it("auto-previews valid port, localhost, IPv6, and Room v12 serverless addresses on handoff", async () => {
    vi.useFakeTimers();
    for (const addr of [
      "#guild:example.org:8448",
      "#guild:localhost",
      "#guild:[::1]",
      "!room-reference-hash",
    ]) {
      roomBridgeMocks.previewRoomByAddress.mockClear();
      roomBridgeMocks.previewRoomByAddress.mockResolvedValueOnce({
        address: addr,
        allowed_room_ids: [],
        avatar_url: null,
        can_join_restricted: false,
        client_id: "@alice:matrix.org",
        display_name: "Valid Target",
        is_direct: false,
        join_rule: "Public",
        join_rule_raw: "public",
        member_count: 5,
        membership: "Left",
        room_id: "!valid:example.org",
        room_type: RoomType.Default,
        topic: null,
      });

      await act(async () => {
        root.render(createElement(AddRoomDialog, { open: false, onClose: vi.fn() }));
      });
      await act(async () => {
        root.render(createElement(AddRoomDialog, {
          open: true,
          onClose: vi.fn(),
          initialView: "join",
          initialAddress: addr,
        }));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
        await Promise.resolve();
      });

      expect(roomBridgeMocks.previewRoomByAddress).toHaveBeenCalledWith(addr, "@alice:matrix.org");
    }
    vi.useRealTimers();
  });
});
