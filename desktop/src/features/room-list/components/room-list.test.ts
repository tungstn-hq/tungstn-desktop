// @vitest-environment happy-dom

import { act } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  baseRoom,
  baseSpace,
  createRoomListHarness,
  roomListBridgeMocks,
  setInputValue,
  type RoomListTestHarness,
} from "./room-list-test-helpers";
import { RoomType } from "@/core/types";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";

describe("RoomList room filtering", () => {
  let harness: RoomListTestHarness;

  beforeEach(() => {
    harness = createRoomListHarness();
  });

  afterEach(async () => {
    await harness.cleanup();
  });

  it("lists orphaned non-DM rooms in the Other rooms meta-space", async () => {
    useSpaceStore.setState({
      spaces: [baseSpace({})],
      roomFilters: [{
        client_id: "client-1",
        space_id: "!space:example.com",
        room_ids: ["!chat:example.com"],
      }],
      activeSpaceId: null,
      activeMetaSpace: "otherRooms",
      isLoading: false,
    });
    useRoomStore.setState({
      rooms: [
        baseRoom({ room_id: "!chat:example.com", display_name: "Chat" }),
        baseRoom({ room_id: "!orphan:example.com", display_name: "Other Room" }),
        baseRoom({
          room_id: "!voice-orphan:example.com",
          display_name: "Other Voice",
          room_type: RoomType.VoipRoom,
        }),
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

    expect(harness.container.textContent).toContain("Other rooms");
    expect(harness.container.textContent).toContain("Other Room");
    expect(harness.container.textContent).toContain("Other Voice");
    expect(harness.container.textContent).not.toContain("Alice Example");
    expect(harness.container.textContent).not.toContain("Chat");
  });

  it("fuzzy-filters only the active Home or Other rooms context", async () => {
    roomListBridgeMocks.getRoomMembers.mockResolvedValue([]);
    useSpaceStore.setState({
      spaces: [],
      roomFilters: [],
      activeSpaceId: null,
      activeMetaSpace: null,
      isLoading: false,
    });
    useRoomStore.setState({
      rooms: [
        baseRoom({
          room_id: "!alice:example.com",
          display_name: "Alice Example",
          is_direct: true,
          member_count: 2,
        }),
        baseRoom({
          room_id: "!bob:example.com",
          display_name: "Bob Example",
          is_direct: true,
          member_count: 2,
        }),
        baseRoom({ room_id: "!general:example.com", display_name: "General Room" }),
        baseRoom({ room_id: "!lounge:example.com", display_name: "Community Lounge" }),
      ],
      activeRoomId: null,
      isLoading: false,
    });

    await act(async () => {
      harness.renderRoomList();
    });

    const header = harness.container.querySelector('[data-slot="sidebar-header"]')!;
    expect(header.textContent).toContain("Messages");
    expect(
      Array.from(header.querySelectorAll("button")).find((button) => button.textContent?.includes("Messages")),
    ).toBeUndefined();

    const homeSearch = searchInput("Search direct messages");
    expect(homeSearch).not.toBeNull();
    await act(async () => setInputValue(homeSearch!, "alce"));

    expect(roomButton("Alice Example")).not.toBeNull();
    expect(highlightedText("Alice Example")).toEqual(["Al", "ce"]);
    expect(roomButton("Bob Example")).toBeNull();
    expect(roomButton("General Room")).toBeNull();

    await act(async () => {
      useSpaceStore.setState({ activeMetaSpace: "otherRooms" });
    });

    const otherRoomsSearch = searchInput("Search other rooms");
    expect(otherRoomsSearch).not.toBeNull();
    expect(otherRoomsSearch!.value).toBe("");
    expect(roomButton("General Room")).not.toBeNull();
    expect(roomButton("Community Lounge")).not.toBeNull();
    expect(roomButton("Alice Example")).toBeNull();

    await act(async () => setInputValue(otherRoomsSearch!, "lunge"));

    expect(roomButton("Community Lounge")).not.toBeNull();
    expect(highlightedText("Community Lounge")).toEqual(["L", "unge"]);
    expect(roomButton("General Room")).toBeNull();

    await act(async () => {
      useSpaceStore.setState({ activeMetaSpace: null });
    });

    expect(searchInput("Search direct messages")?.value).toBe("alce");
    expect(roomButton("Alice Example")).not.toBeNull();
    expect(roomButton("Bob Example")).toBeNull();
  });

  it("applies fzf smart-case search in direct messages and Other rooms", async () => {
    roomListBridgeMocks.getRoomMembers.mockResolvedValue([]);
    useSpaceStore.setState({
      spaces: [],
      roomFilters: [],
      activeSpaceId: null,
      activeMetaSpace: null,
      isLoading: false,
    });
    useRoomStore.setState({
      rooms: [
        baseRoom({
          room_id: "!alice-title:example.com",
          display_name: "Alice Example",
          is_direct: true,
          member_count: 2,
        }),
        baseRoom({
          room_id: "!alice-lower:example.com",
          display_name: "alice lowercase",
          is_direct: true,
          member_count: 2,
        }),
        baseRoom({ room_id: "!project-title:example.com", display_name: "Project Atlas" }),
        baseRoom({ room_id: "!project-lower:example.com", display_name: "project archive" }),
      ],
      activeRoomId: null,
      isLoading: false,
    });

    await act(async () => {
      harness.renderRoomList();
    });

    const homeSearch = searchInput("Search direct messages");
    await act(async () => setInputValue(homeSearch!, "alice"));
    expect(roomButton("Alice Example")).not.toBeNull();
    expect(roomButton("alice lowercase")).not.toBeNull();

    await act(async () => setInputValue(homeSearch!, "Alice"));
    expect(roomButton("Alice Example")).not.toBeNull();
    expect(roomButton("alice lowercase")).toBeNull();

    await act(async () => {
      useSpaceStore.setState({ activeMetaSpace: "otherRooms" });
    });

    const otherRoomsSearch = searchInput("Search other rooms");
    await act(async () => setInputValue(otherRoomsSearch!, "project"));
    expect(roomButton("Project Atlas")).not.toBeNull();
    expect(roomButton("project archive")).not.toBeNull();

    await act(async () => setInputValue(otherRoomsSearch!, "Project"));
    expect(roomButton("Project Atlas")).not.toBeNull();
    expect(roomButton("project archive")).toBeNull();
  });

  it("shows a filter empty state and omits search from space room lists", async () => {
    useSpaceStore.setState({
      spaces: [],
      roomFilters: [],
      activeSpaceId: null,
      activeMetaSpace: "otherRooms",
      isLoading: false,
    });
    useRoomStore.setState({
      rooms: [baseRoom({ room_id: "!general:example.com", display_name: "General Room" })],
      activeRoomId: null,
      isLoading: false,
    });

    await act(async () => {
      harness.renderRoomList();
    });

    await act(async () => setInputValue(searchInput("Search other rooms")!, "zzzz"));
    expect(harness.container.textContent).toContain("No matching rooms.");

    await act(async () => {
      useSpaceStore.setState({
        spaces: [baseSpace({})],
        roomFilters: [{
          client_id: "client-1",
          space_id: "!space:example.com",
          room_ids: ["!general:example.com"],
        }],
        activeSpaceId: "!space:example.com",
        activeMetaSpace: null,
      });
    });

    expect(harness.container.querySelector('input[role="searchbox"]')).toBeNull();
    expect(roomButton("General Room")).not.toBeNull();
  });

  function searchInput(label: string): HTMLInputElement | null {
    return harness.container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
  }

  function roomButton(label: string): HTMLButtonElement | null {
    return harness.container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  }

  function highlightedText(roomLabel: string): string[] {
    return Array.from(
      roomButton(roomLabel)?.querySelectorAll<HTMLElement>('[data-slot="fuzzy-highlight"]') ?? [],
      (highlight) => highlight.textContent ?? "",
    );
  }
});
