// @vitest-environment happy-dom

import { act } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  baseRoom,
  createRoomListHarness,
  roomListBridgeMocks,
  type RoomListTestHarness,
} from "./room-list-test-helpers";
import { MemberPresence, MemberRole } from "@/core/types";
import { avatarCache, avatarCacheUrl } from "@/shared/avatar-cache";
import { useClientStore } from "@/stores/client-store";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";

const aliceAvatar = "mxc://example.com/alice-avatar";
const myAvatar = "mxc://example.com/my-avatar";
const cacheOptions = { clientId: "client-1", size: "md", thumbnail: true } as const;
const aliceImage = avatarCacheUrl(aliceAvatar, cacheOptions);
const myImage = avatarCacheUrl(myAvatar, cacheOptions);

describe("RoomList direct room partners", () => {
  let harness: RoomListTestHarness;

  beforeEach(() => {
    harness = createRoomListHarness();
  });

  afterEach(async () => {
    await harness.cleanup();
  });

  it("resolves one-on-one direct room avatars from the other participant", async () => {
    avatarCache.markOk(aliceImage);
    roomListBridgeMocks.getRoomMembers.mockResolvedValue([
      {
        user_id: "@me:example.com",
        display_name: "Me",
        avatar_url: myAvatar,
        role: MemberRole.Member,
        presence: MemberPresence.Online,
      },
      {
        user_id: "@alice:example.com",
        display_name: "Alice",
        avatar_url: aliceAvatar,
        role: MemberRole.Member,
        presence: MemberPresence.Online,
      },
    ]);
    useSpaceStore.setState({ activeSpaceId: null });
    useRoomStore.setState({
      rooms: [
        baseRoom({
          room_id: "!dm:example.com",
          display_name: "Alice Example",
          is_direct: true,
          member_count: 2,
        }),
      ],
      activeRoomId: null,
      isLoading: false,
    });

    await act(async () => {
      harness.renderRoomList();
    });

    await expectAliceAvatar();
    expect(roomListBridgeMocks.getRoomMembers).toHaveBeenCalledWith(
      "client-1",
      "!dm:example.com",
    );
  });

  it("shows the one-on-one unread dot at the full indicator width", async () => {
    roomListBridgeMocks.getRoomMembers.mockResolvedValue([]);
    useSpaceStore.setState({ activeSpaceId: null });
    useRoomStore.setState({
      rooms: [
        baseRoom({
          room_id: "!unread-dm:example.com",
          display_name: "Unread direct message",
          is_direct: true,
          member_count: 2,
          unread_count: 1,
        }),
      ],
      activeRoomId: null,
      isLoading: false,
    });

    await act(async () => {
      harness.renderRoomList();
    });

    const indicator = harness.container.querySelector<HTMLElement>(
      '[data-slot="room-unread-indicator"]',
    );
    expect(indicator).not.toBeNull();
    expect(indicator?.className).toContain("h-2");
    expect(indicator?.className).toContain("translate-x-0");
    expect(indicator?.className).not.toContain("-translate-x-1/2");
  });

  it("plays a direct partner avatar while the whole room row is hovered", async () => {
    const avatarSource = "mxc://example.com/alice-gif";
    avatarCache.markOk(avatarCacheUrl(avatarSource, {
      clientId: "client-1",
      size: "md",
      thumbnail: true,
    }));
    roomListBridgeMocks.getRoomMembers.mockResolvedValue([
      {
        user_id: "@me:example.com",
        display_name: "Me",
        avatar_url: null,
        role: MemberRole.Member,
        presence: MemberPresence.Online,
      },
      {
        user_id: "@alice:example.com",
        display_name: "Alice",
        avatar_url: avatarSource,
        role: MemberRole.Member,
        presence: MemberPresence.Online,
      },
    ]);
    useSpaceStore.setState({ activeSpaceId: null });
    useRoomStore.setState({
      rooms: [
        baseRoom({
          room_id: "!dm-hover:example.com",
          display_name: "Alice Example",
          is_direct: true,
          member_count: 2,
        }),
      ],
      activeRoomId: null,
      isLoading: false,
    });

    await act(async () => {
      harness.renderRoomList();
    });
    const roomButton = await viWaitFor(() => {
      const button = harness.container.querySelector<HTMLButtonElement>(
        'button[aria-label="Alice Example"]',
      );
      expect(button).not.toBeNull();
      return button!;
    });

    await act(async () => {
      roomButton.dispatchEvent(
        new PointerEvent("pointerover", { bubbles: true }),
      );
    });

    expect(
      roomButton
        .querySelector('[data-slot="avatar-motion-image"]')
        ?.getAttribute("src"),
    ).toContain("tungstn-media-playback://media");
  });

  it("reuses resolved direct room avatars when returning from a space", async () => {
    avatarCache.markOk(aliceImage);
    roomListBridgeMocks.getRoomMembers.mockResolvedValue([
      {
        user_id: "@me:example.com",
        display_name: "Me",
        avatar_url: myAvatar,
        role: MemberRole.Member,
        presence: MemberPresence.Online,
      },
      {
        user_id: "@alice:example.com",
        display_name: "Alice",
        avatar_url: aliceAvatar,
        role: MemberRole.Member,
        presence: MemberPresence.Online,
      },
    ]);
    useSpaceStore.setState({ activeSpaceId: null });
    useRoomStore.setState({
      rooms: [
        baseRoom({
          room_id: "!dm:example.com",
          display_name: "Alice Example",
          is_direct: true,
          member_count: 2,
        }),
        baseRoom({ room_id: "!chat:example.com", display_name: "Chat" }),
      ],
      activeRoomId: null,
      isLoading: false,
    });

    await act(async () => {
      harness.renderRoomList();
    });

    await expectAliceAvatar();
    expect(roomListBridgeMocks.getRoomMembers).toHaveBeenCalledOnce();

    await act(async () => {
      useSpaceStore.setState({ activeSpaceId: "!space:example.com" });
    });
    roomListBridgeMocks.getRoomMembers.mockClear();
    await act(async () => {
      useSpaceStore.setState({ activeSpaceId: null });
    });

    expect(harness.container.querySelector(`img[src="${aliceImage}"]`)).not.toBeNull();
    expect(roomListBridgeMocks.getRoomMembers).not.toHaveBeenCalled();
  });

  it("waits for the local profile before resolving direct room partners", async () => {
    avatarCache.markOk(aliceImage);
    roomListBridgeMocks.getRoomMembers.mockResolvedValue([
      {
        user_id: "@me:example.com",
        display_name: "Me",
        avatar_url: myAvatar,
        role: MemberRole.Member,
        presence: MemberPresence.Online,
      },
      {
        user_id: "@alice:example.com",
        display_name: "Alice",
        avatar_url: aliceAvatar,
        role: MemberRole.Member,
        presence: MemberPresence.Online,
      },
    ]);
    useClientStore.setState({ myProfile: null });
    useSpaceStore.setState({ activeSpaceId: null });
    useRoomStore.setState({
      rooms: [
        baseRoom({
          room_id: "!dm:example.com",
          display_name: "Alice Example",
          is_direct: true,
          member_count: 2,
        }),
      ],
      activeRoomId: null,
      isLoading: false,
    });

    await act(async () => {
      harness.renderRoomList();
    });

    expect(roomListBridgeMocks.getRoomMembers).not.toHaveBeenCalled();

    await act(async () => {
      useClientStore.setState({
        myProfile: {
          user_id: "@me:example.com",
          device_id: "DEVICE1",
          display_name: "Me",
          avatar_url: myAvatar,
          profile_status: null,
          profile_bio: null,
          username_style: null,
          username_style_state: "absent",
          banner_url: null,
          member_card_background: null,
          member_card_background_state: "absent",
        },
      });
    });

    await expectAliceAvatar();
    expect(harness.container.querySelector(`img[src="${myImage}"]`)).toBeNull();
  });

  it("does not use the local user avatar when a direct room partner is unavailable", async () => {
    avatarCache.markOk(myImage);
    roomListBridgeMocks.getRoomMembers.mockResolvedValue([
      {
        user_id: "@me:example.com",
        display_name: "Me",
        avatar_url: myAvatar,
        role: MemberRole.Member,
        presence: MemberPresence.Online,
      },
    ]);
    useSpaceStore.setState({ activeSpaceId: null });
    useRoomStore.setState({
      rooms: [
        baseRoom({
          room_id: "!dm:example.com",
          display_name: "Alice Example",
          is_direct: true,
          member_count: 2,
        }),
      ],
      activeRoomId: null,
      isLoading: false,
    });

    await act(async () => {
      harness.renderRoomList();
    });

    await expectRoomMembersLoaded();
    expect(harness.container.querySelector(`img[src="${myImage}"]`)).toBeNull();
    expect(harness.container.textContent).toContain("Alice Example");
  });

  async function expectAliceAvatar(): Promise<void> {
    await viWaitFor(() => {
      expect(harness.container.querySelector(`img[src="${aliceImage}"]`)).not.toBeNull();
    });
  }

  async function expectRoomMembersLoaded(): Promise<void> {
    await viWaitFor(() => {
      expect(roomListBridgeMocks.getRoomMembers).toHaveBeenCalledWith(
        "client-1",
        "!dm:example.com",
      );
    });
  }
});

async function viWaitFor<T>(assertion: () => T): Promise<T> {
  const { vi } = await import("vitest");
  return vi.waitFor(assertion);
}
