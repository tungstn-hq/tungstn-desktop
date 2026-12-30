import { describe, expect, it, vi } from "vitest";
import { handleResyncEvent } from "@/core/events/handlers/resync";
import { handleRoomsEvent } from "@/core/events/handlers/rooms";
import { handleSpacesEvent } from "@/core/events/handlers/spaces";
import { baseRoom, baseSpace } from "./event-handlers-test-fixtures";

describe("room and space event handlers", () => {
  it("refetches authoritative active-client state after resync requests", () => {
    const fetchRooms = vi.fn();
    const fetchSpaces = vi.fn();
    const hydrateNotifications = vi.fn();
    const loadClientSyncStatus = vi.fn();
    const refreshMyProfile = vi.fn();
    const resyncOpenTimelines = vi.fn();

    const handled = handleResyncEvent(
      { domain: "ResyncNeeded", payload: { missed_events: 12 } },
      {
        activeClientId: "client",
        fetchRooms,
        fetchSpaces,
        hydrateNotifications,
        loadClientSyncStatus,
        refreshMyProfile,
        resyncOpenTimelines,
      },
    );

    expect(handled).toBe(true);
    expect(fetchRooms).toHaveBeenCalledWith("client");
    expect(fetchSpaces).toHaveBeenCalledWith("client");
    expect(hydrateNotifications).toHaveBeenCalledWith("client");
    expect(loadClientSyncStatus).toHaveBeenCalledWith("client");
    expect(refreshMyProfile).toHaveBeenCalledTimes(1);
    expect(resyncOpenTimelines).toHaveBeenCalledWith("client");
  });

  it("acknowledges resync requests without refetching when no client is active", () => {
    const fetchRooms = vi.fn();
    const handled = handleResyncEvent(
      { domain: "ResyncNeeded", payload: { missed_events: 1 } },
      {
        activeClientId: null,
        fetchRooms,
        fetchSpaces: vi.fn(),
        hydrateNotifications: vi.fn(),
        loadClientSyncStatus: vi.fn(),
        refreshMyProfile: vi.fn(),
        resyncOpenTimelines: vi.fn(),
      },
    );

    expect(handled).toBe(true);
    expect(fetchRooms).not.toHaveBeenCalled();
  });

  it("refreshes non-room state after sync completion", () => {
    const fetchRooms = vi.fn();
    const fetchSpaces = vi.fn();
    const hydrateNotifications = vi.fn();
    const handled = handleRoomsEvent(
      { domain: "SyncCompleted", payload: { client_id: "client" } },
      {
        fetchRooms,
        fetchSpaces,
        upsertRoom: vi.fn(),
        removeRoom: vi.fn(),
        hydrateNotifications,
        refreshMyProfile: vi.fn(),
        applyRoomUnread: vi.fn(),
      },
    );

    expect(handled).toBe(true);
    expect(fetchRooms).not.toHaveBeenCalled();
    expect(fetchSpaces).toHaveBeenCalledTimes(1);
    expect(hydrateNotifications).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("refreshes posting permissions on a room list update only when encryption changes (%s)", (encryptionChanged) => {
    const fetchRooms = vi.fn();
    const upsertRoom = vi.fn();
    const applyRoomUnread = vi.fn();
    const hydrateNotifications = vi.fn();
    const invalidateRoomPermissions = vi.fn();
    const room = baseRoom({ unread_count: 3, highlight_count: 1 });

    const handled = handleRoomsEvent(
      { domain: "RoomListEntryUpdated", payload: { room } },
      {
        fetchRooms,
        fetchSpaces: vi.fn(),
        upsertRoom,
        getRoom: () => ({ ...room, unread_count: 0, is_encrypted: encryptionChanged ? !room.is_encrypted : room.is_encrypted }),
        removeRoom: vi.fn(),
        hydrateNotifications,
        refreshMyProfile: vi.fn(),
        applyRoomUnread,
        invalidateRoomPermissions,
      },
    );

    expect(handled).toBe(true);
    expect(upsertRoom).toHaveBeenCalledWith(room);
    expect(fetchRooms).not.toHaveBeenCalled();
    expect(applyRoomUnread).toHaveBeenCalledWith("client", "!room:example.com", 3, 1);
    expect(invalidateRoomPermissions).toHaveBeenCalledTimes(encryptionChanged ? 1 : 0);
    expect(hydrateNotifications).toHaveBeenCalledWith("client");
  });

  it("applies rich room list removals without refetching rooms", () => {
    const fetchRooms = vi.fn();
    const removeRoom = vi.fn();
    const hydrateNotifications = vi.fn();
    const invalidateRoomPermissions = vi.fn();

    const handled = handleRoomsEvent(
      {
        domain: "RoomListEntryRemoved",
        payload: { client_id: "client", room_id: "!room:example.com" },
      },
      {
        fetchRooms,
        fetchSpaces: vi.fn(),
        upsertRoom: vi.fn(),
        removeRoom,
        hydrateNotifications,
        refreshMyProfile: vi.fn(),
        applyRoomUnread: vi.fn(),
        invalidateRoomPermissions,
      },
    );

    expect(handled).toBe(true);
    expect(removeRoom).toHaveBeenCalledWith("client", "!room:example.com", {
      preserveActive: true,
      forgetNavigationMemory: false,
    });
    expect(fetchRooms).not.toHaveBeenCalled();
    expect(invalidateRoomPermissions).toHaveBeenCalledWith("client", "!room:example.com");
    expect(hydrateNotifications).toHaveBeenCalledWith("client");
  });

  it("routes only space domain events to the space handler", () => {
    const fetchSpaces = vi.fn();
    const hydrateNotifications = vi.fn();
    const invalidateRoomPermissions = vi.fn();

    expect(
      handleSpacesEvent(
        { domain: "SpaceChildrenChanged", payload: { client_id: "client", space_id: "!space" } },
        { fetchSpaces, upsertSpace: vi.fn(), removeSpace: vi.fn(), hydrateNotifications, invalidateRoomPermissions },
      ),
    ).toBe(true);
    expect(fetchSpaces).toHaveBeenCalledTimes(1);
    expect(invalidateRoomPermissions).toHaveBeenCalledWith("client", "!space");
    expect(hydrateNotifications).toHaveBeenCalledTimes(1);

    expect(
      handleSpacesEvent(
        { domain: "RoomUpdated", payload: { client_id: "client", room_id: "!room" } },
        { fetchSpaces, upsertSpace: vi.fn(), removeSpace: vi.fn(), hydrateNotifications },
      ),
    ).toBe(false);
  });

  it("applies rich space list updates and removals without refetching spaces", () => {
    const fetchSpaces = vi.fn();
    const upsertSpace = vi.fn();
    const removeSpace = vi.fn();
    const hydrateNotifications = vi.fn();
    const invalidateRoomPermissions = vi.fn();
    const space = baseSpace();

    expect(
      handleSpacesEvent(
        { domain: "SpaceListEntryUpdated", payload: { space } },
        { fetchSpaces, upsertSpace, removeSpace, hydrateNotifications, invalidateRoomPermissions },
      ),
    ).toBe(true);
    expect(upsertSpace).toHaveBeenCalledWith(space);
    expect(fetchSpaces).not.toHaveBeenCalled();
    expect(invalidateRoomPermissions).toHaveBeenCalledWith("client", "!space:example.com");
    expect(hydrateNotifications).toHaveBeenCalledWith("client");

    expect(
      handleSpacesEvent(
        {
          domain: "SpaceListEntryRemoved",
          payload: { client_id: "client", space_id: "!space:example.com" },
        },
        { fetchSpaces, upsertSpace, removeSpace, hydrateNotifications, invalidateRoomPermissions },
      ),
    ).toBe(true);
    expect(removeSpace).toHaveBeenCalledWith("client", "!space:example.com", {
      preserveActive: true,
    });
    expect(fetchSpaces).not.toHaveBeenCalled();
    expect(invalidateRoomPermissions).toHaveBeenCalledWith("client", "!space:example.com");
  });

  it("refreshes room data for room updates", () => {
    const fetchRooms = vi.fn();
    const invalidateRoomPermissions = vi.fn();
    const handled = handleRoomsEvent(
      { domain: "RoomUpdated", payload: { client_id: "client", room_id: "!room" } },
      {
        fetchRooms,
        fetchSpaces: vi.fn(),
        upsertRoom: vi.fn(),
        removeRoom: vi.fn(),
        hydrateNotifications: vi.fn(),
        refreshMyProfile: vi.fn(),
        applyRoomUnread: vi.fn(),
        invalidateRoomPermissions,
      },
    );

    expect(handled).toBe(true);
    expect(fetchRooms).toHaveBeenCalledTimes(1);
    expect(invalidateRoomPermissions).toHaveBeenCalledWith("client", "!room");
  });

  it("mirrors space rail notification summaries and space notification update progress", () => {
    const applySpaceRailNotifications = vi.fn();
    const applySpaceNotificationUpdateProgress = vi.fn();
    const deps = {
      fetchSpaces: vi.fn(),
      upsertSpace: vi.fn(),
      removeSpace: vi.fn(),
      hydrateNotifications: vi.fn(),
      applySpaceRailNotifications,
      applySpaceNotificationUpdateProgress,
    };

    const summaryMap = {
      "!space:example.com": { mode: "Muted" as const, joined_room_count: 3, all_default: false },
    };
    const spacesMap = {
      "!space:example.com": { unread: 0, highlights: 0 },
    };

    expect(
      handleSpacesEvent(
        {
          domain: "SpaceRailUpdated",
          payload: {
            client_id: "client",
            generation: 2,
            revision: 4,
            groups: [],
            provisional_parents: [],
            badge_snapshot: {
              client_id: "client",
              generation: 2,
              revision: 9,
              badges: {
                home: { unread: 0, highlights: 0 },
                other_rooms: { unread: 0, highlights: 0 },
                has_other_rooms: false,
                spaces: spacesMap,
                folders: {},
                space_notifications: summaryMap,
              },
            },
          },
        },
        deps,
      ),
    ).toBe(true);
    expect(applySpaceRailNotifications).toHaveBeenCalledWith(
      "client",
      2,
      9,
      summaryMap,
      spacesMap,
      new Set<string>(),
    );

    expect(
      handleSpacesEvent(
        {
          domain: "SpaceRailBadgesUpdated",
          payload: {
            client_id: "client",
            generation: 2,
            revision: 10,
            badges: {
              home: { unread: 0, highlights: 0 },
              other_rooms: { unread: 0, highlights: 0 },
              has_other_rooms: false,
              spaces: spacesMap,
              folders: {},
              space_notifications: summaryMap,
            },
          },
        },
        deps,
      ),
    ).toBe(true);
    expect(applySpaceRailNotifications).toHaveBeenLastCalledWith(
      "client",
      2,
      10,
      summaryMap,
      spacesMap,
    );

    const progress = {
      client_id: "client",
      space_id: "!space:example.com",
      operation_id: 5,
      mode: "DontNotify" as const,
      total_rooms: 6,
      completed_rooms: 2,
      failed_rooms: 0,
      done: false,
    };
    expect(
      handleSpacesEvent(
        { domain: "SpaceNotificationUpdateProgress", payload: progress },
        deps,
      ),
    ).toBe(true);
    expect(applySpaceNotificationUpdateProgress).toHaveBeenCalledWith(progress);
  });
});
