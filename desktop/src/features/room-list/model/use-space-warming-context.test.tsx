// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RoomType, type ClientSyncStatus, type RoomSummary, type SpaceSummary } from "@/core/types";

const mockSetWarmingContext = vi.hoisted(() => vi.fn());
const mockPreloadAvatar = vi.hoisted(() => vi.fn());
const mockFetchRoomPermissions = vi.hoisted(() => vi.fn());
const mockGetCachedRoomPermissions = vi.hoisted(() => vi.fn());
const mockHasCachedPowerLevelTagsMeta = vi.hoisted(() => vi.fn());
const mockWarmPowerLevelTagsMeta = vi.hoisted(() => vi.fn());
const mockEnsureEmoticonRoomLoaded = vi.hoisted(() => vi.fn());
const mockOpenTimeline = vi.hoisted(() => vi.fn());
const mockGetWarmTimelineSnapshot = vi.hoisted(() => vi.fn());

vi.mock("@/core/bridge/rooms", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/core/bridge/rooms")>();
  return {
    ...actual,
    setWarmingContext: mockSetWarmingContext,
  };
});

vi.mock("@/shared/avatar-cache", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/shared/avatar-cache")>();
  return {
    ...actual,
    preloadAvatar: mockPreloadAvatar,
  };
});

vi.mock("@/features/permissions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/permissions")>();
  return {
    ...actual,
    fetchRoomPermissions: mockFetchRoomPermissions,
    getCachedRoomPermissions: mockGetCachedRoomPermissions,
  };
});

vi.mock("@/features/room-members", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/room-members")>();
  return {
    ...actual,
    hasCachedRoomPowerLevelTagsMeta: mockHasCachedPowerLevelTagsMeta,
    warmRoomPowerLevelTagsMeta: mockWarmPowerLevelTagsMeta,
  };
});

vi.mock("@/features/timeline", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/timeline")>();
  return {
    ...actual,
    getWarmTimelineSnapshot: mockGetWarmTimelineSnapshot,
    useTimelineOpenAction: () => mockOpenTimeline,
  };
});

import { useEmoticonPacksStore } from "@/shared/emoticon-packs-store";
import { useClientStore } from "@/stores/client-store";
import { useClientSyncStatusStore } from "@/stores/client-sync-status-store";
import { useNavigationMemoryStore } from "@/stores/navigation-memory-store";
import { useNotificationStore } from "@/stores/notification-store";
import { useRoomOrderStore } from "@/stores/room-order-store";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";
import { invalidateWorkspace } from "@/stores/workspace-generation";
import { resetRoomListSectionsState } from "../components/room-list-sections/room-list-body";
import {
  MAX_SPACE_WARMING_AVATAR_PRELOADS,
  SPACE_WARMING_STARTUP_IDLE_MS,
  SPACE_WARMING_SWITCH_DEBOUNCE_MS,
  resetSpaceWarmingContextSeq,
  useSpaceWarmingContext,
} from "./use-space-warming-context";

function makeRoom(roomId: string, overrides: Partial<RoomSummary> = {}): RoomSummary {
  return {
    client_id: "client-1",
    room_id: roomId,
    display_name: roomId,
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
    is_direct: false,
    is_marked_unread: false,
    invite_sender_id: null,
    can_invite: true,
    unread_count: 0,
    highlight_count: 0,
    last_event_timestamp: Date.now() - 60_000,
    last_event_preview: null,
    push_rule: "Notify",
    member_count: 10,
    ...overrides,
  };
}

function makeSpace(spaceId: string): SpaceSummary {
  return {
    client_id: "client-1",
    space_id: spaceId,
    display_name: spaceId,
    avatar_url: null,
    banner_url: null,
    topic: null,
    permalink: null,
    room_version: "10",
    order: null,
    upgrade: {
      predecessor_room_id: null,
      successor_room_id: null,
      successor_reason: null,
    },
    membership: "Joined",
  };
}

function makeSyncStatus(
  clientId: string,
  lifecycle: ClientSyncStatus["lifecycle"] = "Running",
  roomListKind: ClientSyncStatus["room_list"]["kind"] = "Loaded",
): ClientSyncStatus {
  return {
    client_id: clientId,
    last_error: null,
    lifecycle,
    room_list:
      roomListKind === "Loaded"
        ? { kind: "Loaded", maximum_number_of_rooms: 10, visible_entry_count: 10 }
        : roomListKind === "NotLoaded"
          ? { kind: "NotLoaded" }
          : { kind: "Unknown" },
  };
}

function setDocumentHidden(hidden: boolean): void {
  Object.defineProperty(document, "hidden", {
    configurable: true,
    get: () => hidden,
  });
}

function WarmingHost() {
  useSpaceWarmingContext();
  return null;
}

describe("useSpaceWarmingContext", () => {
  let container: HTMLDivElement;
  let root: Root;
  let ensureRoomLoadedSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    setDocumentHidden(false);
    resetSpaceWarmingContextSeq();
    resetRoomListSectionsState();

    mockSetWarmingContext.mockReset();
    mockSetWarmingContext.mockResolvedValue({
      accepted: true,
      sender_avatar_urls: [],
    });
    mockPreloadAvatar.mockReset();
    mockFetchRoomPermissions.mockReset();
    mockFetchRoomPermissions.mockResolvedValue({ status: "ready", value: {} });
    mockGetCachedRoomPermissions.mockReset();
    mockGetCachedRoomPermissions.mockReturnValue(undefined);
    mockHasCachedPowerLevelTagsMeta.mockReset();
    mockHasCachedPowerLevelTagsMeta.mockReturnValue(false);
    mockWarmPowerLevelTagsMeta.mockReset();
    mockWarmPowerLevelTagsMeta.mockResolvedValue(undefined);
    mockEnsureEmoticonRoomLoaded.mockReset();
    mockEnsureEmoticonRoomLoaded.mockResolvedValue(undefined);
    mockOpenTimeline.mockReset();
    mockGetWarmTimelineSnapshot.mockReset();
    mockGetWarmTimelineSnapshot.mockReturnValue({
      warmRoomKeys: new Set<string>(),
      recentRoomIds: [],
    });

    useEmoticonPacksStore.getState().reset();
    ensureRoomLoadedSpy = vi
      .spyOn(useEmoticonPacksStore.getState(), "ensureRoomLoaded")
      .mockImplementation(mockEnsureEmoticonRoomLoaded);

    useClientStore.setState({ activeClientId: "client-1" });
    useClientSyncStatusStore.setState({
      statuses: {
        "client-1": makeSyncStatus("client-1", "Running", "Loaded"),
      },
    });
    useRoomStore.setState({
      activeRoomId: "!active:example.com",
      rooms: [
        makeRoom("!active:example.com"),
        makeRoom("!r1:example.com", { unread_count: 2 }),
        makeRoom("!r2:example.com"),
        makeRoom("!r3:example.com"),
        makeRoom("!r4:example.com"),
        makeRoom("!voice1:example.com", { room_type: RoomType.VoipRoom }),
        makeRoom("!muted:example.com", { push_rule: "DontNotify" }),
        makeRoom("!other1:example.com"),
        makeRoom("!dm1:example.com", { is_direct: true }),
      ],
    });
    useSpaceStore.setState({
      activeSpaceId: "!space-1:example.com",
      activeMetaSpace: null,
      spaces: [
        makeSpace("!space-1:example.com"),
        makeSpace("!space-2:example.com"),
      ],
      roomFilters: [
        {
          client_id: "client-1",
          space_id: "!space-1:example.com",
          room_ids: [
            "!active:example.com",
            "!r1:example.com",
            "!r2:example.com",
            "!r3:example.com",
            "!r4:example.com",
            "!voice1:example.com",
            "!muted:example.com",
          ],
        },
        {
          client_id: "client-1",
          space_id: "!space-2:example.com",
          room_ids: ["!r2:example.com"],
        },
      ],
    });
    useRoomOrderStore.setState({ orderBySpace: {} });
    useNavigationMemoryStore.getState().clear();
    useNotificationStore.setState({ roomUnread: {} });

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    ensureRoomLoadedSpy.mockRestore();
    setDocumentHidden(false);
    vi.useRealTimers();
  });

  it("waits 1,500ms on initial startup idle before dispatching contextSeq 1", async () => {
    await act(async () => {
      root.render(createElement(WarmingHost));
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(SPACE_WARMING_STARTUP_IDLE_MS - 1);
    });
    expect(mockSetWarmingContext).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(mockSetWarmingContext).toHaveBeenCalledTimes(1);
    expect(mockSetWarmingContext).toHaveBeenCalledWith(
      expect.objectContaining({
        clientId: "client-1",
        contextSeq: 1,
        scopeKey: "space:!space-1:example.com",
        activeRoomId: "!active:example.com",
      }),
    );
    expect(mockOpenTimeline).not.toHaveBeenCalled();
  });

  it("debounces subsequent space/meta-space switches by 200ms and cancels intermediate switches", async () => {
    await act(async () => {
      root.render(createElement(WarmingHost));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SPACE_WARMING_STARTUP_IDLE_MS);
    });
    expect(mockSetWarmingContext).toHaveBeenCalledTimes(1);

    // Rapid rail scrubbing: space-2 -> home -> otherRooms within < 200ms each
    await act(async () => {
      useSpaceStore.setState({ activeSpaceId: "!space-2:example.com", activeMetaSpace: null });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });

    await act(async () => {
      useSpaceStore.setState({ activeSpaceId: null, activeMetaSpace: null });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });

    await act(async () => {
      useSpaceStore.setState({ activeSpaceId: null, activeMetaSpace: "otherRooms" });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SPACE_WARMING_SWITCH_DEBOUNCE_MS - 1);
    });
    expect(mockSetWarmingContext).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(mockSetWarmingContext).toHaveBeenCalledTimes(2);
    expect(mockSetWarmingContext).toHaveBeenLastCalledWith(
      expect.objectContaining({
        clientId: "client-1",
        contextSeq: 2,
        scopeKey: "otherRooms",
        candidates: [expect.objectContaining({ roomId: "!other1:example.com", kind: "text" })],
      }),
    );
  });

  it("gates on document.hidden, SyncLifecycle === Running, and RoomListStatus === Loaded, recovering cleanly", async () => {
    setDocumentHidden(true);
    useClientSyncStatusStore.setState({
      statuses: {
        "client-1": makeSyncStatus("client-1", "Recovering", "NotLoaded"),
      },
    });

    await act(async () => {
      root.render(createElement(WarmingHost));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SPACE_WARMING_STARTUP_IDLE_MS + 500);
    });
    expect(mockSetWarmingContext).not.toHaveBeenCalled();

    // Sync Running + NotLoaded still gated
    await act(async () => {
      useClientSyncStatusStore.setState({
        statuses: { "client-1": makeSyncStatus("client-1", "Running", "NotLoaded") },
      });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SPACE_WARMING_STARTUP_IDLE_MS);
    });
    expect(mockSetWarmingContext).not.toHaveBeenCalled();

    // Sync Running + Loaded, but document still hidden -> still gated
    await act(async () => {
      useClientSyncStatusStore.setState({
        statuses: { "client-1": makeSyncStatus("client-1", "Running", "Loaded") },
      });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SPACE_WARMING_STARTUP_IDLE_MS);
    });
    expect(mockSetWarmingContext).not.toHaveBeenCalled();

    // Document becomes visible -> triggers after startup idle
    await act(async () => {
      setDocumentHidden(false);
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SPACE_WARMING_STARTUP_IDLE_MS);
    });
    expect(mockSetWarmingContext).toHaveBeenCalledTimes(1);

    // Sync drops to Recovering and recovers -> re-triggers with 200ms debounce
    await act(async () => {
      useClientSyncStatusStore.setState({
        statuses: { "client-1": makeSyncStatus("client-1", "Recovering", "Loaded") },
      });
    });
    await act(async () => {
      useClientSyncStatusStore.setState({
        statuses: { "client-1": makeSyncStatus("client-1", "Running", "Loaded") },
      });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SPACE_WARMING_SWITCH_DEBOUNCE_MS);
    });
    expect(mockSetWarmingContext).toHaveBeenCalledTimes(2);
    expect(mockSetWarmingContext).toHaveBeenLastCalledWith(
      expect.objectContaining({ contextSeq: 2 }),
    );
  });

  it("runs Tier 3 avatar preloading (<= 24) and lightweight metadata hydration for top 3 eligible text rooms without openTimeline", async () => {
    const thirtyAvatars = Array.from(
      { length: 30 },
      (_, i) => `mxc://example.com/avatar-${i}`,
    );
    mockSetWarmingContext.mockResolvedValueOnce({
      accepted: true,
      sender_avatar_urls: thirtyAvatars,
    });

    // Mark !r2 as already having cached permissions and power-level tags
    mockGetCachedRoomPermissions.mockImplementation((_clientId: string, roomId: string) =>
      roomId === "!r2:example.com" ? { status: "ready", value: {} } : undefined,
    );
    mockHasCachedPowerLevelTagsMeta.mockImplementation((_clientId: string, roomId: string) =>
      roomId === "!r2:example.com",
    );

    await act(async () => {
      root.render(createElement(WarmingHost));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SPACE_WARMING_STARTUP_IDLE_MS);
    });

    expect(mockPreloadAvatar).toHaveBeenCalledTimes(MAX_SPACE_WARMING_AVATAR_PRELOADS);
    expect(mockPreloadAvatar).toHaveBeenNthCalledWith(1, "mxc://example.com/avatar-0", {
      clientId: "client-1",
      size: "md",
      thumbnail: true,
    });
    expect(mockPreloadAvatar).toHaveBeenNthCalledWith(24, "mxc://example.com/avatar-23", {
      clientId: "client-1",
      size: "md",
      thumbnail: true,
    });

    // Top 3 text rooms are !r1, !r2, !r3 (!r4 is 4th, !voice1 is voice, !muted has negative score)
    expect(mockFetchRoomPermissions).toHaveBeenCalledTimes(2);
    expect(mockFetchRoomPermissions).toHaveBeenCalledWith("client-1", "!r1:example.com");
    expect(mockFetchRoomPermissions).toHaveBeenCalledWith("client-1", "!r3:example.com");

    expect(mockEnsureEmoticonRoomLoaded).toHaveBeenCalledTimes(3);
    expect(mockEnsureEmoticonRoomLoaded).toHaveBeenCalledWith("client-1", "!r1:example.com", {
      localOnly: true,
    });
    expect(mockEnsureEmoticonRoomLoaded).toHaveBeenCalledWith("client-1", "!r2:example.com", {
      localOnly: true,
    });
    expect(mockEnsureEmoticonRoomLoaded).toHaveBeenCalledWith("client-1", "!r3:example.com", {
      localOnly: true,
    });

    expect(mockWarmPowerLevelTagsMeta).toHaveBeenCalledTimes(2);
    expect(mockWarmPowerLevelTagsMeta).toHaveBeenCalledWith("client-1", "!r1:example.com");
    expect(mockWarmPowerLevelTagsMeta).toHaveBeenCalledWith("client-1", "!r3:example.com");

    expect(mockOpenTimeline).not.toHaveBeenCalled();
  });

  it("cancels Tier 3 hydration on stale responses from rapid space switch or workspaceGeneration advance", async () => {
    let resolveFirst!: (value: { accepted: boolean; sender_avatar_urls: string[] }) => void;
    mockSetWarmingContext.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve;
        }),
    );

    await act(async () => {
      root.render(createElement(WarmingHost));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SPACE_WARMING_STARTUP_IDLE_MS);
    });
    expect(mockSetWarmingContext).toHaveBeenCalledTimes(1);

    // Advance workspaceGeneration while first IPC is still in flight
    await act(async () => {
      invalidateWorkspace();
      resolveFirst({
        accepted: true,
        sender_avatar_urls: ["mxc://example.com/stale"],
      });
      await Promise.resolve();
    });

    expect(mockPreloadAvatar).not.toHaveBeenCalled();
    expect(mockFetchRoomPermissions).not.toHaveBeenCalled();
    expect(mockEnsureEmoticonRoomLoaded).not.toHaveBeenCalled();
    expect(mockWarmPowerLevelTagsMeta).not.toHaveBeenCalled();

    // Switching space in the new generation keeps contextSeq strictly monotonic (2, never resets to 1)
    // so Rust SpaceWarmCoordinator.last_context_seq never rejects post-switch updates, while using startup idle delay.
    await act(async () => {
      useSpaceStore.setState({ activeSpaceId: "!space-2:example.com", activeMetaSpace: null });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SPACE_WARMING_SWITCH_DEBOUNCE_MS);
    });
    expect(mockSetWarmingContext).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        SPACE_WARMING_STARTUP_IDLE_MS - SPACE_WARMING_SWITCH_DEBOUNCE_MS,
      );
    });
    expect(mockSetWarmingContext).toHaveBeenCalledTimes(2);
    expect(mockSetWarmingContext).toHaveBeenLastCalledWith(
      expect.objectContaining({
        contextSeq: 2,
        scopeKey: "space:!space-2:example.com",
      }),
    );
  });

  it("keeps contextSeq strictly monotonic across Account A -> Account B -> Account A and immediately deactivates outgoing client", async () => {
    useClientSyncStatusStore.setState({
      statuses: {
        "client-1": {
          client_id: "client-1",
          lifecycle: "Running",
          room_list: { kind: "Loaded", maximum_number_of_rooms: 10, visible_entry_count: 10 },
          last_error: null,
        },
        "client-2": {
          client_id: "client-2",
          lifecycle: "Running",
          room_list: { kind: "Loaded", maximum_number_of_rooms: 10, visible_entry_count: 10 },
          last_error: null,
        },
      },
    });

    await act(async () => {
      root.render(createElement(WarmingHost));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SPACE_WARMING_STARTUP_IDLE_MS);
    });
    expect(mockSetWarmingContext).toHaveBeenCalledTimes(1);
    const seq1 = mockSetWarmingContext.mock.calls[0]![0].contextSeq;
    expect(seq1).toBe(1);

    // Switch Account A -> Account B (advancing workspaceGeneration like switchAccount)
    await act(async () => {
      invalidateWorkspace();
      useClientStore.setState({ activeClientId: "client-2" });
    });

    // Immediately sends __inactive__ clear for client-1 with strictly greater contextSeq
    expect(mockSetWarmingContext).toHaveBeenCalledTimes(2);
    const deactivateA = mockSetWarmingContext.mock.calls[1]![0];
    expect(deactivateA).toEqual({
      clientId: "client-1",
      contextSeq: 2,
      scopeKey: "__inactive__",
      activeRoomId: null,
      candidates: [],
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(SPACE_WARMING_STARTUP_IDLE_MS);
    });
    expect(mockSetWarmingContext).toHaveBeenCalledTimes(3);
    expect(mockSetWarmingContext.mock.calls[2]![0]).toMatchObject({
      clientId: "client-2",
      contextSeq: 3,
    });

    // Switch back Account B -> Account A: client-2 is deactivated (seq 4) and client-1 gets seq 5 (> 2)
    await act(async () => {
      invalidateWorkspace();
      useClientStore.setState({ activeClientId: "client-1" });
    });
    expect(mockSetWarmingContext).toHaveBeenCalledTimes(4);
    expect(mockSetWarmingContext.mock.calls[3]![0]).toEqual({
      clientId: "client-2",
      contextSeq: 4,
      scopeKey: "__inactive__",
      activeRoomId: null,
      candidates: [],
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(SPACE_WARMING_STARTUP_IDLE_MS);
    });
    expect(mockSetWarmingContext).toHaveBeenCalledTimes(5);
    expect(mockSetWarmingContext.mock.calls[4]![0]).toMatchObject({
      clientId: "client-1",
      contextSeq: 5,
    });
  });

  it("skips Tier 3 hydration when backend returns accepted: false", async () => {
    mockSetWarmingContext.mockResolvedValueOnce({
      accepted: false,
      sender_avatar_urls: ["mxc://example.com/ignored"],
    });

    await act(async () => {
      root.render(createElement(WarmingHost));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SPACE_WARMING_STARTUP_IDLE_MS);
    });

    expect(mockSetWarmingContext).toHaveBeenCalledTimes(1);
    expect(mockPreloadAvatar).not.toHaveBeenCalled();
    expect(mockFetchRoomPermissions).not.toHaveBeenCalled();
    expect(mockEnsureEmoticonRoomLoaded).not.toHaveBeenCalled();
    expect(mockWarmPowerLevelTagsMeta).not.toHaveBeenCalled();
  });
});
