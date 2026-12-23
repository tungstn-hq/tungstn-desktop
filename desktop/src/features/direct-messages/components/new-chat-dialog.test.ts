// @vitest-environment happy-dom

import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { RoomSummary } from "@/core/types";
import { RoomType } from "@/core/types";
import { isValidMatrixUserId } from "./new-chat-dialog.model";

// ── Mocks ─────────────────────────────────────────────────

const bridgeMocks = vi.hoisted(() => ({
  createDirectMessage: vi.fn(),
  getUserProfile: vi.fn(),
}));

vi.mock("@/core/bridge/profile", () => ({
  getUserProfile: (...args: unknown[]) => bridgeMocks.getUserProfile(...args),
}));
vi.mock("@/core/bridge/rooms", () => ({
  createDirectMessage: (...args: unknown[]) => bridgeMocks.createDirectMessage(...args),
}));

vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ open, children }: { open: boolean; children: React.ReactNode }) =>
    open ? createElement("div", { "data-testid": "dialog" }, children) : null,
  DialogContent: ({ children }: { children: React.ReactNode }) =>
    createElement("div", null, children),
  DialogHeader: ({ children }: { children: React.ReactNode }) =>
    createElement("div", null, children),
  DialogTitle: ({ children }: { children: React.ReactNode }) =>
    createElement("h2", null, children),
  DialogDescription: ({ children }: { children: React.ReactNode }) =>
    createElement("p", null, children),
  DialogFooter: ({ children }: { children: React.ReactNode }) =>
    createElement("div", null, children),
}));



import { useRoomStore } from "@/stores/room-store";
import { useClientStore } from "@/stores/client-store";
import { profileCache } from "@/features/profile";
import { avatarCache, avatarCacheUrl } from "@/shared/avatar-cache";
import { NewChatDialog } from "../index";

// ── Helpers ───────────────────────────────────────────────

function setInputValue(input: HTMLInputElement, value: string) {
  const nativeValueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  nativeValueSetter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

const baseDmRoom = (overrides: Partial<RoomSummary> = {}): RoomSummary => ({
  client_id: "client-1",
  room_id: "!dm1:example.com",
  display_name: "Alice",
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
  is_direct: true,
  invite_sender_id: null,
  can_invite: true,
  unread_count: 0,
  highlight_count: 0,
  last_event_timestamp: 1,
  last_event_preview: null,
  push_rule: "Notify",
  member_count: 2,
  ...overrides,
});

describe("isValidMatrixUserId", () => {
  it("returns true for @user:server.com", () => {
    expect(isValidMatrixUserId("@user:server.com")).toBe(true);
  });

  it("returns true for longer Matrix IDs", () => {
    expect(isValidMatrixUserId("@alice:matrix.org")).toBe(true);
    expect(isValidMatrixUserId("@bob.smith:my.homeserver.example.com")).toBe(true);
  });

  it("returns false for plain text", () => {
    expect(isValidMatrixUserId("alice")).toBe(false);
    expect(isValidMatrixUserId("alice@example.com")).toBe(false);
    expect(isValidMatrixUserId("@useronly")).toBe(false);
    expect(isValidMatrixUserId("")).toBe(false);
  });
});

describe("NewChatDialog", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    bridgeMocks.createDirectMessage.mockReset();
    bridgeMocks.getUserProfile.mockReset();
    profileCache.reset();
    bridgeMocks.getUserProfile.mockResolvedValue({
      user_id: "@new:example.com",
      display_name: null,
      avatar_url: null,
      profile_status: null,
      profile_bio: null,
    });

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    useRoomStore.setState({
      rooms: [
        baseDmRoom({ room_id: "!dm-alice:example.com", display_name: "Alice", is_direct: true }),
        baseDmRoom({ room_id: "!dm-bob:example.com", display_name: "Bob", is_direct: true }),
        baseDmRoom({
          room_id: "!general:example.com",
          display_name: "General",
          is_direct: false,
        }),
      ],
      activeRoomId: null,
      isLoading: false,
    });
    useClientStore.setState({
      clientIds: ["client-1"],
      activeClientId: "client-1",
    } as ReturnType<typeof useClientStore.getState>);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it("does not render existing DM rooms as contact suggestions", async () => {
    await act(async () => {
      root.render(createElement(NewChatDialog, { open: true, onClose: vi.fn() }));
    });

    expect(container.textContent).toContain("Recipient");
    expect(container.textContent).not.toContain("Alice");
    expect(container.textContent).not.toContain("Bob");
    expect(container.textContent).not.toContain("General");
  });

  it("renders nothing when open=false", async () => {
    await act(async () => {
      root.render(createElement(NewChatDialog, { open: false, onClose: vi.fn() }));
    });

    expect(container.querySelector("[data-testid='dialog']")).toBeNull();
  });

  it("keeps the start action disabled for non-Matrix input", async () => {
    await act(async () => {
      root.render(createElement(NewChatDialog, { open: true, onClose: vi.fn() }));
    });

    const input = container.querySelector("input")!;
    expect(input).not.toBeNull();

    await act(async () => {
      setInputValue(input, "ali");
    });

    const buttons = Array.from(container.querySelectorAll("button")) as HTMLButtonElement[];
    const startBtn = buttons.find((b) => b.textContent?.includes("Start Chat"));
    expect(startBtn).toBeTruthy();
    expect(startBtn!.disabled).toBe(true);
    expect(container.textContent).not.toContain("Start chat");
  });

  it("calls createDirectMessage and setActiveRoom when submitting a new Matrix ID", async () => {
    vi.useFakeTimers();
    try {
      const returnedRoomId = "!new-dm:example.com";
      bridgeMocks.createDirectMessage.mockResolvedValue(returnedRoomId);

      const onClose = vi.fn();
      await act(async () => {
        root.render(createElement(NewChatDialog, { open: true, onClose }));
      });

      const input = container.querySelector("input")!;
      await act(async () => {
        setInputValue(input, "@new:example.com");
        vi.advanceTimersByTime(401);
      });

      // "Start Chat" button should now be enabled
      const buttons = Array.from(container.querySelectorAll("button")) as HTMLButtonElement[];
      const startBtn = buttons.find((b) => b.textContent?.includes("Start Chat"));
      expect(startBtn).toBeTruthy();
      expect(startBtn!.disabled).toBe(false);

      await act(async () => {
        startBtn!.click();
      });

      expect(bridgeMocks.createDirectMessage).toHaveBeenCalledWith("client-1", "@new:example.com");
      expect(useRoomStore.getState().activeRoomId).toBe(returnedRoomId);
      expect(onClose).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders fetched Matrix profile details for a new Matrix ID", async () => {
    vi.useFakeTimers();
    try {
      const avatarUrl = avatarCacheUrl("mxc://example.com/avatar", {
        clientId: "client-1",
        size: "lg",
        thumbnail: true,
      });
      avatarCache.markOk(avatarUrl);
      bridgeMocks.getUserProfile.mockResolvedValue({
        user_id: "@new:example.com",
        display_name: "New Person",
        avatar_url: "mxc://example.com/avatar",
        profile_status: null,
        profile_bio: null,
      });

      await act(async () => {
        root.render(createElement(NewChatDialog, { open: true, onClose: vi.fn() }));
      });

      const input = container.querySelector("input")!;
      await act(async () => {
        setInputValue(input, "@new:example.com");
        vi.advanceTimersByTime(401);
      });

      await vi.waitFor(() => {
        expect(bridgeMocks.getUserProfile).toHaveBeenCalledWith("client-1", "@new:example.com");
        expect(container.textContent).toContain("New Person");
      });

      expect(Array.from(container.querySelectorAll("img")).some((img) => img.getAttribute("src") === avatarUrl)).toBe(
        true,
      );
    } finally {
      vi.useRealTimers();
    }
  });
});
