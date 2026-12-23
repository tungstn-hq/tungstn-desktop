import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SpaceSummary } from "@/core/types";

const bridgeMocks = vi.hoisted(() => ({
  getSpaceRoomFilters: vi.fn(),
  getSpaces: vi.fn(),
}));

vi.mock("@/core/bridge/spaces", () => ({
  getSpaceRoomFilters: bridgeMocks.getSpaceRoomFilters,
  getSpaces: bridgeMocks.getSpaces,
}));

import { useNavigationStore } from "@/features/navigation/navigation-store";
import { useSpaceStore } from "./space-store";

function baseSpace(overrides: Partial<SpaceSummary> = {}): SpaceSummary {
  return {
    client_id: "client",
    space_id: "!space:example.com",
    display_name: "Space",
    order: null,
    avatar_url: null,
    banner_url: null,
    topic: null,
    permalink: null,
    room_version: "10",
    upgrade: {
      predecessor_room_id: null,
      successor_room_id: null,
      successor_reason: null,
    },
    membership: "Joined",
    ...overrides,
  };
}

beforeEach(() => {
  useSpaceStore.setState({
    spaces: [],
    roomFilters: [],
    activeSpaceId: null,
    activeSpacePath: [],
    activeMetaSpace: null,
    isLoading: false,
    hasInitialized: false,
  });
  bridgeMocks.getSpaces.mockReset();
  bridgeMocks.getSpaceRoomFilters.mockReset();
});

describe("space store — hasInitialized", () => {
  it("starts as false", () => {
    expect(useSpaceStore.getState().hasInitialized).toBe(false);
  });

  it("becomes true after a successful fetch", async () => {
    bridgeMocks.getSpaces.mockResolvedValue([]);
    await useSpaceStore.getState().fetchSpaces();
    expect(useSpaceStore.getState().hasInitialized).toBe(true);
  });

  it("hydrates SDK UI room filters with the space list", async () => {
    const space = baseSpace();
    const roomFilters = [{
      client_id: "client",
      space_id: space.space_id,
      room_ids: ["!alice:example.org", "!bob:example.org"],
    }];
    bridgeMocks.getSpaces.mockResolvedValue([space]);
    bridgeMocks.getSpaceRoomFilters.mockResolvedValue(roomFilters);

    await useSpaceStore.getState().fetchSpaces("client");

    expect(useSpaceStore.getState().spaces).toEqual([space]);
    expect(useSpaceStore.getState().roomFilters).toEqual(roomFilters);
  });

  it("becomes true even when the fetch throws", async () => {
    bridgeMocks.getSpaces.mockRejectedValue(new Error("network error"));
    await useSpaceStore.getState().fetchSpaces();
    expect(useSpaceStore.getState().hasInitialized).toBe(true);
  });

  it("clears isLoading after a successful fetch", async () => {
    bridgeMocks.getSpaces.mockResolvedValue([]);
    await useSpaceStore.getState().fetchSpaces();
    expect(useSpaceStore.getState().isLoading).toBe(false);
  });

  it("clears isLoading after a failed fetch", async () => {
    bridgeMocks.getSpaces.mockRejectedValue(new Error("network error"));
    await useSpaceStore.getState().fetchSpaces();
    expect(useSpaceStore.getState().isLoading).toBe(false);
  });

  it("upserts a new space without fetching", () => {
    const space = baseSpace();

    useSpaceStore.getState().upsertSpace(space);

    expect(useSpaceStore.getState().spaces).toEqual([space]);
    expect(useSpaceStore.getState().hasInitialized).toBe(true);
    expect(bridgeMocks.getSpaces).not.toHaveBeenCalled();
  });

  it("replaces an existing space for the same client and space id", () => {
    const original = baseSpace({ display_name: "Original" });
    const updated = baseSpace({ display_name: "Updated", topic: "Updated topic" });

    useSpaceStore.getState().upsertSpace(original);
    useSpaceStore.getState().upsertSpace(updated);

    expect(useSpaceStore.getState().spaces).toEqual([updated]);
  });

  it("removes a space and clears active selection", () => {
    const space = baseSpace();
    useSpaceStore.setState({ spaces: [space], activeSpaceId: space.space_id, activeMetaSpace: null });

    useSpaceStore.getState().removeSpace(space.client_id, space.space_id);

    expect(useSpaceStore.getState().spaces).toEqual([]);
    expect(useSpaceStore.getState().activeSpaceId).toBeNull();
  });

  it("preserves the active space during transient space-list entry removals", () => {
    const space = baseSpace();
    useSpaceStore.setState({ spaces: [space], activeSpaceId: space.space_id, activeMetaSpace: null });

    useSpaceStore.getState().removeSpace(space.client_id, space.space_id, {
      preserveActive: true,
    });

    expect(useSpaceStore.getState().spaces).toEqual([space]);
    expect(useSpaceStore.getState().activeSpaceId).toBe(space.space_id);
    expect(useSpaceStore.getState().activeMetaSpace).toBeNull();
  });

  it("tracks the Other rooms meta-space separately from real spaces", () => {
    useSpaceStore.getState().setActiveOtherRooms();

    expect(useSpaceStore.getState().activeSpaceId).toBeNull();
    expect(useSpaceStore.getState().activeMetaSpace).toBe("otherRooms");

    useSpaceStore.getState().setActiveSpace("!space:example.com");

    expect(useSpaceStore.getState().activeSpaceId).toBe("!space:example.com");
    expect(useSpaceStore.getState().activeMetaSpace).toBeNull();
  });

  it("tracks the actual subspace navigation path without choosing a canonical parent", () => {
    const engineering = baseSpace({
      space_id: "!engineering:example.com",
      display_name: "Engineering",
    });
    const platform = baseSpace({
      space_id: "!platform:example.com",
      display_name: "Platform",
    });
    useSpaceStore.setState({ spaces: [engineering, platform] });

    useSpaceStore.getState().setActiveSpace(engineering.space_id);
    expect(useSpaceStore.getState().activeSpacePath).toEqual([
      {
        clientId: "client",
        spaceId: engineering.space_id,
        displayName: "Engineering",
      },
    ]);

    useSpaceStore.getState().setActiveSpace(platform.space_id, [
      {
        clientId: "client",
        spaceId: engineering.space_id,
        displayName: "Engineering",
      },
      {
        clientId: "client",
        spaceId: platform.space_id,
        displayName: "Platform",
      },
    ]);
    expect(useSpaceStore.getState().activeSpacePath.map((entry) => entry.displayName)).toEqual([
      "Engineering",
      "Platform",
    ]);

    useSpaceStore.getState().setActiveSpace(platform.space_id);
    expect(useSpaceStore.getState().activeSpacePath.map((entry) => entry.displayName)).toEqual([
      "Platform",
    ]);
  });

  it("records inbox as the canonical destination when clearing the active space", () => {
    useSpaceStore.getState().setActiveSpace("!space:example.com");
    useSpaceStore.getState().setActiveSpace(null);

    expect(useNavigationStore.getState().destination).toEqual({ kind: "inbox" });
  });
});
