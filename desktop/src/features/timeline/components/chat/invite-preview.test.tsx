// @vitest-environment happy-dom

import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { RoomType, type RoomSummary } from "@/core/types";

const bridgeMocks = vi.hoisted(() => ({
  acceptInvite: vi.fn(async () => undefined),
  declineInvite: vi.fn(async () => undefined),
}));

vi.mock("@/core/bridge/rooms", () => bridgeMocks);

import { InvitePreview } from "./invite-preview";

function inviteRoom(overrides: Partial<RoomSummary> = {}): RoomSummary {
  return {
    client_id: "client-1",
    room_id: "!invite:example.com",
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
    membership: "Invited",
    is_encrypted: true,
    is_direct: true,
    invite_sender_id: "@alice:example.com",
    can_invite: false,
    unread_count: 0,
    highlight_count: 0,
    last_event_timestamp: null,
    last_event_preview: null,
    push_rule: "Notify",
    member_count: 2,
    ...overrides,
  };
}

describe("InvitePreview", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    bridgeMocks.acceptInvite.mockClear();
    bridgeMocks.declineInvite.mockClear();
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it("renders DM-flavored copy when the invite is a direct message", () => {
    act(() => {
      root.render(createElement(InvitePreview, { room: inviteRoom() }));
    });

    expect(container.textContent).toContain("invited you to chat");
    expect(container.textContent).toContain("Start chatting");
  });

  it("renders room-flavored copy for non-DM invites", () => {
    act(() => {
      root.render(
        createElement(InvitePreview, {
          room: inviteRoom({
            display_name: "Public Room",
            is_direct: false,
            member_count: 12,
          }),
        }),
      );
    });

    expect(container.textContent).toContain("You're invited to Public Room");
    const acceptButton = Array.from(container.querySelectorAll("button")).find((b) =>
      (b.textContent ?? "").includes("Accept"),
    );
    expect(acceptButton).toBeDefined();
  });

  it("calls bridge.acceptInvite when Accept is clicked", async () => {
    const onAccepted = vi.fn();
    act(() => {
      root.render(createElement(InvitePreview, { room: inviteRoom(), onAccepted }));
    });

    const acceptButton = Array.from(container.querySelectorAll("button")).find((b) =>
      (b.textContent ?? "").includes("Start chatting"),
    );
    expect(acceptButton).toBeDefined();

    await act(async () => {
      acceptButton!.click();
      await Promise.resolve();
    });

    expect(bridgeMocks.acceptInvite).toHaveBeenCalledWith("client-1", "!invite:example.com");
    expect(onAccepted).toHaveBeenCalled();
  });

  it("calls bridge.declineInvite without blocking when Decline is clicked", async () => {
    const onDeclined = vi.fn();
    act(() => {
      root.render(createElement(InvitePreview, { room: inviteRoom(), onDeclined }));
    });

    const declineButton = Array.from(container.querySelectorAll("button")).find(
      (b) => (b.textContent ?? "").trim() === "Decline",
    );
    expect(declineButton).toBeDefined();

    await act(async () => {
      declineButton!.click();
      await Promise.resolve();
    });

    expect(bridgeMocks.declineInvite).toHaveBeenCalledWith(
      "client-1",
      "!invite:example.com",
      false,
    );
    expect(onDeclined).toHaveBeenCalled();
  });

  it("calls bridge.declineInvite with block when Decline & block is clicked", async () => {
    act(() => {
      root.render(createElement(InvitePreview, { room: inviteRoom() }));
    });

    const blockButton = Array.from(container.querySelectorAll("button")).find((b) =>
      (b.textContent ?? "").includes("Decline & block"),
    );
    expect(blockButton).toBeDefined();

    await act(async () => {
      blockButton!.click();
      await Promise.resolve();
    });

    expect(bridgeMocks.declineInvite).toHaveBeenCalledWith(
      "client-1",
      "!invite:example.com",
      true,
    );
  });
});
