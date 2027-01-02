// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MemberPresence,
  MemberRole,
  type MemberInfo,
  type RoomPowerLevelState,
  type RoomPowerLevelTags,
} from "@/core/types";
import {
  useRoomPowerLevelTags,
  type UseRoomPowerLevelTagsResult,
} from "./use-room-power-level-tags";
import {
  MAX_INACTIVE_MEMBER_LIST_ROOMS,
  MAX_INACTIVE_MEMBER_ROWS,
  MAX_INACTIVE_ROOM_ENTRIES,
  ROOM_POWER_LEVEL_TAGS_REFRESH_DEBOUNCE_MS,
  clearRoomPowerLevelTagsForClient,
  getRoomPowerLevelTagsKeyEpochCountForTests,
  handleRoomPowerLevelTagsRoomUpdated,
  resetRoomPowerLevelTagsCache,
  roomPowerLevelTagsKey,
  useRoomPowerLevelTagsStore,
} from "../state/room-power-level-tags-store";

const roomBridgeMocks = vi.hoisted(() => ({
  getRoomMembers: vi.fn(),
  getRoomPowerLevels: vi.fn(),
  getRoomPowerLevelTags: vi.fn(),
}));

const spaceBridgeMocks = vi.hoisted(() => ({
  getSpaceMembers: vi.fn(),
}));

vi.mock("@/core/bridge/rooms", () => roomBridgeMocks);
vi.mock("@/core/bridge/spaces", () => spaceBridgeMocks);

function makePowerLevels(overrides: Partial<RoomPowerLevelState> = {}): RoomPowerLevelState {
  return {
    defaults: {
      users_default: 0,
      events_default: 0,
      state_default: 50,
      invite: 0,
      kick: 50,
      ban: 50,
      redact: 50,
      notifications_room: 50,
    },
    events: [],
    users: [
      {
        user_id: "@mod:example.org",
        display_name: "Mod",
        avatar_url: null,
        power_level: 50,
        can_edit: true,
      },
    ],
    current_user_id: "@admin:example.org",
    current_user_power_level: 100,
    creator_user_ids: ["@creator:example.org"],
    current_user_is_creator: false,
    can_edit: true,
    ...overrides,
  };
}

function makeTags(overrides: Partial<RoomPowerLevelTags> = {}): RoomPowerLevelTags {
  return {
    source: "Cinny",
    can_edit: true,
    tags: [
      { level: 50, name: "Officer", color: "#30a46c", icon: null },
      { level: 0, name: "Citizen", color: "#3b82f6", icon: { kind: "emoji", value: "🌱" } },
    ],
    ...overrides,
  };
}

function makeMember(userId: string, powerLevel = 0): MemberInfo {
  return {
    user_id: userId,
    display_name: userId,
    avatar_url: null,
    role: MemberRole.Member,
    presence: MemberPresence.Online,
    power_level: powerLevel,
    is_creator: false,
  };
}

describe("useRoomPowerLevelTags shared store", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.resetAllMocks();
    resetRoomPowerLevelTagsCache();
    roomBridgeMocks.getRoomPowerLevels.mockResolvedValue(makePowerLevels());
    roomBridgeMocks.getRoomPowerLevelTags.mockResolvedValue(makeTags());
    roomBridgeMocks.getRoomMembers.mockResolvedValue([
      makeMember("@mod:example.org", 50),
      makeMember("@alice:example.org", 0),
    ]);
    spaceBridgeMocks.getSpaceMembers.mockResolvedValue([]);

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    resetRoomPowerLevelTagsCache();
    vi.useRealTimers();
  });

  it("skips getRoomMembers when includeMembers is false while resolving level-0 custom tags", async () => {
    let chatViewResult!: UseRoomPowerLevelTagsResult;
    let voiceSidebarResult!: UseRoomPowerLevelTagsResult;

    function ChatViewCaller() {
      chatViewResult = useRoomPowerLevelTags("client-1", "!room:example.org");
      return null;
    }

    function VoiceSidebarCaller() {
      voiceSidebarResult = useRoomPowerLevelTags("client-1", "!room:example.org", {
        includeMembers: false,
      });
      return null;
    }

    await act(async () => {
      root.render(
        createElement("div", null, createElement(ChatViewCaller), createElement(VoiceSidebarCaller)),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(roomBridgeMocks.getRoomPowerLevels).toHaveBeenCalledTimes(1);
    expect(roomBridgeMocks.getRoomPowerLevelTags).toHaveBeenCalledTimes(1);
    expect(roomBridgeMocks.getRoomMembers).not.toHaveBeenCalled();

    // Level-0 (users_default) custom tag resolves without getRoomMembers.
    expect(chatViewResult.tagByUserId.get("@alice:example.org")).toMatchObject({
      name: "Citizen",
      color: "#3b82f6",
      icon: { kind: "emoji", value: "🌱" },
      level: 0,
    });
    expect(chatViewResult.tagByUserId.get("@creator:example.org")).toMatchObject({
      name: "Creator",
      isCreator: true,
    });
    expect(voiceSidebarResult.powerLevels?.defaults.users_default).toBe(0);
  });

  it("deduplicates meta fetches across callers and keeps non-member caller lookup reference stable when MemberList loads members", async () => {
    let chatResult!: UseRoomPowerLevelTagsResult;
    const memberListRef: { current: UseRoomPowerLevelTagsResult | null } = { current: null };
    let chatRenderCount = 0;

    function ChatCaller() {
      chatRenderCount += 1;
      chatResult = useRoomPowerLevelTags("client-1", "!room:example.org");
      return null;
    }

    function MemberListCaller() {
      memberListRef.current = useRoomPowerLevelTags("client-1", "!room:example.org", {
        includeMembers: true,
      });
      return null;
    }

    function Host({ showMemberList }: { showMemberList: boolean }) {
      return createElement(
        "div",
        null,
        createElement(ChatCaller),
        showMemberList ? createElement(MemberListCaller) : null,
      );
    }

    await act(async () => {
      root.render(createElement(Host, { showMemberList: false }));
      await Promise.resolve();
      await Promise.resolve();
    });

    const lookupBeforeMemberList = chatResult.tagByUserId;
    const rendersBeforeMemberList = chatRenderCount;
    expect(roomBridgeMocks.getRoomMembers).not.toHaveBeenCalled();

    await act(async () => {
      root.render(createElement(Host, { showMemberList: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    // Meta endpoints were already cached; only getRoomMembers ran.
    expect(roomBridgeMocks.getRoomPowerLevels).toHaveBeenCalledTimes(1);
    expect(roomBridgeMocks.getRoomPowerLevelTags).toHaveBeenCalledTimes(1);
    expect(roomBridgeMocks.getRoomMembers).toHaveBeenCalledTimes(1);
    expect(memberListRef.current?.members).toHaveLength(2);
    // ChatView lookup reference stays identical so EventTiles do not re-render.
    expect(chatResult.tagByUserId).toBe(lookupBeforeMemberList);
    // Only the Host prop toggle re-rendered ChatCaller once; members resolution caused zero extra renders.
    expect(chatRenderCount).toBe(rendersBeforeMemberList + 1);
  });

  it("debounces RoomUpdated bursts and skips getRoomMembers when no member-list caller is mounted", async () => {
    vi.useFakeTimers();
    let latest!: UseRoomPowerLevelTagsResult;

    function ChatCaller() {
      latest = useRoomPowerLevelTags("client-1", "!room:example.org");
      return null;
    }

    await act(async () => {
      root.render(createElement(ChatCaller));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(roomBridgeMocks.getRoomPowerLevels).toHaveBeenCalledTimes(1);
    expect(roomBridgeMocks.getRoomMembers).not.toHaveBeenCalled();

    roomBridgeMocks.getRoomPowerLevelTags.mockResolvedValueOnce(
      makeTags({
        tags: [{ level: 0, name: "Resident", color: "#22c55e", icon: null }],
      }),
    );

    await act(async () => {
      handleRoomPowerLevelTagsRoomUpdated("client-1", "!room:example.org");
      handleRoomPowerLevelTagsRoomUpdated("client-1", "!room:example.org");
      handleRoomPowerLevelTagsRoomUpdated("client-1", "!room:example.org");
      await vi.advanceTimersByTimeAsync(ROOM_POWER_LEVEL_TAGS_REFRESH_DEBOUNCE_MS - 10);
    });
    expect(roomBridgeMocks.getRoomPowerLevels).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
      await Promise.resolve();
    });

    expect(roomBridgeMocks.getRoomPowerLevels).toHaveBeenCalledTimes(2);
    expect(roomBridgeMocks.getRoomPowerLevelTags).toHaveBeenCalledTimes(2);
    expect(roomBridgeMocks.getRoomMembers).not.toHaveBeenCalled();
    expect(latest.tagByUserId.get("@alice:example.org")?.name).toBe("Resident");
  });

  it("propagates optimistic level changes across callers and clears cached state per client", async () => {
    let chatResult!: UseRoomPowerLevelTagsResult;
    let memberListResult!: UseRoomPowerLevelTagsResult;

    function BothCallers() {
      chatResult = useRoomPowerLevelTags("client-1", "!room:example.org");
      memberListResult = useRoomPowerLevelTags("client-1", "!room:example.org", {
        includeMembers: true,
      });
      return null;
    }

    await act(async () => {
      root.render(createElement(BothCallers));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(chatResult.tagByUserId.get("@alice:example.org")?.name).toBe("Citizen");

    await act(async () => {
      memberListResult.applyOptimisticLevelChange("@alice:example.org", 50);
    });

    expect(chatResult.tagByUserId.get("@alice:example.org")?.name).toBe("Officer");
    expect(memberListResult.members.find((m) => m.user_id === "@alice:example.org")?.power_level).toBe(50);

    await act(async () => {
      clearRoomPowerLevelTagsForClient("client-1");
      await Promise.resolve();
    });
    // Mounted callers automatically reload after client cache clear.
    expect(roomBridgeMocks.getRoomPowerLevels).toHaveBeenCalledTimes(2);
  });

  it("does not pin hasMeta or hasMembers on transient IPC failure and retries on remount", async () => {
    roomBridgeMocks.getRoomPowerLevels.mockRejectedValueOnce(new Error("transient pl failure"));
    roomBridgeMocks.getRoomMembers.mockRejectedValueOnce(new Error("transient members failure"));

    let latest!: UseRoomPowerLevelTagsResult;
    function Harness() {
      latest = useRoomPowerLevelTags("client-1", "!flaky:example.org", {
        includeMembers: true,
      });
      return null;
    }

    await act(async () => {
      root.render(createElement(Harness));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(roomBridgeMocks.getRoomPowerLevels).toHaveBeenCalledTimes(1);
    expect(roomBridgeMocks.getRoomMembers).toHaveBeenCalledTimes(1);

    // Unmount and remount: transient failures must not have poisoned hasMeta/hasMembers.
    await act(async () => {
      root.render(null);
    });
    await act(async () => {
      root.render(createElement(Harness));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(roomBridgeMocks.getRoomPowerLevels).toHaveBeenCalledTimes(2);
    expect(roomBridgeMocks.getRoomMembers).toHaveBeenCalledTimes(2);
    expect(latest.powerLevels).not.toBeNull();
    expect(latest.members.length).toBeGreaterThan(0);
  });

  it("does not trigger an IPC retry storm and settles loading to false on deferred async rejection", async () => {
    let rejectLevels!: (error: Error) => void;
    let rejectTags!: (error: Error) => void;
    let rejectMembers!: (error: Error) => void;

    roomBridgeMocks.getRoomPowerLevels.mockImplementation(
      () => new Promise<RoomPowerLevelState>((_resolve, reject) => {
        rejectLevels = reject;
      }),
    );
    roomBridgeMocks.getRoomPowerLevelTags.mockImplementation(
      () => new Promise<RoomPowerLevelTags>((_resolve, reject) => {
        rejectTags = reject;
      }),
    );
    roomBridgeMocks.getRoomMembers.mockImplementation(
      () => new Promise<MemberInfo[]>((_resolve, reject) => {
        rejectMembers = reject;
      }),
    );

    let latest!: UseRoomPowerLevelTagsResult;
    function Harness() {
      latest = useRoomPowerLevelTags("client-1", "!deferred-fail:example.org", {
        includeMembers: true,
      });
      return null;
    }

    // Commit intermediate loadingMeta: true / loadingMembers: true render before rejecting.
    await act(async () => {
      root.render(createElement(Harness));
      await Promise.resolve();
    });

    const key = roomPowerLevelTagsKey("client-1", "!deferred-fail:example.org");
    expect(latest.loading).toBe(true);
    expect(useRoomPowerLevelTagsStore.getState().entries[key]?.loadingMeta).toBe(true);
    expect(useRoomPowerLevelTagsStore.getState().entries[key]?.loadingMembers).toBe(true);
    expect(roomBridgeMocks.getRoomPowerLevels).toHaveBeenCalledTimes(1);
    expect(roomBridgeMocks.getRoomPowerLevelTags).toHaveBeenCalledTimes(1);
    expect(roomBridgeMocks.getRoomMembers).toHaveBeenCalledTimes(1);

    // Reject meta first while members is still pending: meta must NOT retry while members finishes.
    await act(async () => {
      rejectLevels(new Error("levels failed"));
      rejectTags(new Error("tags failed"));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(roomBridgeMocks.getRoomPowerLevels).toHaveBeenCalledTimes(1);
    expect(roomBridgeMocks.getRoomPowerLevelTags).toHaveBeenCalledTimes(1);
    expect(roomBridgeMocks.getRoomMembers).toHaveBeenCalledTimes(1);
    expect(useRoomPowerLevelTagsStore.getState().entries[key]?.metaFailed).toBe(true);
    expect(latest.loading).toBe(true);

    // Now reject members and flush several microtask turns: no retry storm, loading settles false.
    await act(async () => {
      rejectMembers(new Error("members failed"));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(roomBridgeMocks.getRoomPowerLevels).toHaveBeenCalledTimes(1);
    expect(roomBridgeMocks.getRoomPowerLevelTags).toHaveBeenCalledTimes(1);
    expect(roomBridgeMocks.getRoomMembers).toHaveBeenCalledTimes(1);
    expect(useRoomPowerLevelTagsStore.getState().entries[key]?.membersFailed).toBe(true);
    expect(latest.loading).toBe(false);
  });

  it("clears cached members to empty on RoomUpdated when no member-list consumer is mounted and makes subsequent RoomUpdated a member no-op", async () => {
    vi.useFakeTimers();

    function ChatCaller() {
      useRoomPowerLevelTags("client-1", "!room:example.org");
      return null;
    }

    function MemberListCaller() {
      useRoomPowerLevelTags("client-1", "!room:example.org", {
        includeMembers: true,
      });
      return null;
    }

    function Host({ showMemberList }: { showMemberList: boolean }) {
      return createElement(
        "div",
        null,
        createElement(ChatCaller),
        showMemberList ? createElement(MemberListCaller) : null,
      );
    }

    await act(async () => {
      root.render(createElement(Host, { showMemberList: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    const key = roomPowerLevelTagsKey("client-1", "!room:example.org");
    expect(useRoomPowerLevelTagsStore.getState().entries[key]?.hasMembers).toBe(true);
    expect(useRoomPowerLevelTagsStore.getState().entries[key]?.members).toHaveLength(2);

    // Unmount member-list consumer while keeping ChatCaller mounted.
    await act(async () => {
      root.render(createElement(Host, { showMemberList: false }));
    });

    // First RoomUpdated drops stale members array to empty without calling getRoomMembers.
    await act(async () => {
      handleRoomPowerLevelTagsRoomUpdated("client-1", "!room:example.org");
      await vi.advanceTimersByTimeAsync(ROOM_POWER_LEVEL_TAGS_REFRESH_DEBOUNCE_MS);
      await Promise.resolve();
      await Promise.resolve();
    });

    const entryAfterFirstUpdate = useRoomPowerLevelTagsStore.getState().entries[key];
    expect(entryAfterFirstUpdate?.hasMembers).toBe(false);
    expect(entryAfterFirstUpdate?.membersFailed).toBe(false);
    expect(entryAfterFirstUpdate?.members).toEqual([]);
    expect(roomBridgeMocks.getRoomMembers).toHaveBeenCalledTimes(1);
    const emptyMembersRef = entryAfterFirstUpdate?.members;

    // Subsequent RoomUpdated hits the early-return guard for members without mutating members.
    let memberClearTransitions = 0;
    const unsubscribe = useRoomPowerLevelTagsStore.subscribe((state, prevState) => {
      const next = state.entries[key];
      const prev = prevState.entries[key];
      if (next && prev && next.members !== prev.members) {
        memberClearTransitions += 1;
      }
    });

    const setStateSpy = vi.spyOn(useRoomPowerLevelTagsStore, "setState");
    await act(async () => {
      handleRoomPowerLevelTagsRoomUpdated("client-1", "!room:example.org");
      await vi.advanceTimersByTimeAsync(ROOM_POWER_LEVEL_TAGS_REFRESH_DEBOUNCE_MS);
      await Promise.resolve();
      await Promise.resolve();
    });
    unsubscribe();

    // First setState call in debounce callback is the member-drop guard returning unchanged state.
    const firstUpdater = setStateSpy.mock.calls[0]?.[0];
    expect(typeof firstUpdater).toBe("function");
    if (typeof firstUpdater === "function") {
      const snapshot = useRoomPowerLevelTagsStore.getState();
      expect(firstUpdater(snapshot)).toBe(snapshot);
    }
    setStateSpy.mockRestore();

    expect(memberClearTransitions).toBe(0);
    expect(useRoomPowerLevelTagsStore.getState().entries[key]?.members).toBe(emptyMembersRef);
    expect(roomBridgeMocks.getRoomMembers).toHaveBeenCalledTimes(1);
  });

  it("caps inactive cached room entries with LRU eviction without evicting active consumers", async () => {
    function ActiveCaller() {
      useRoomPowerLevelTags("client-1", "!active:example.org");
      return null;
    }

    await act(async () => {
      root.render(createElement(ActiveCaller));
      await Promise.resolve();
      await Promise.resolve();
    });

    const store = useRoomPowerLevelTagsStore.getState();
    for (let i = 0; i < MAX_INACTIVE_ROOM_ENTRIES; i += 1) {
      await store.ensureLoaded("client-1", `!inactive-${i}:example.org`, { includeMembers: false });
    }

    // Touch !inactive-0 so !inactive-1 becomes the oldest inactive entry.
    await store.ensureLoaded("client-1", "!inactive-0:example.org", { includeMembers: false });

    // Load 3 more inactive rooms to trigger LRU eviction.
    await store.ensureLoaded("client-1", "!overflow-1:example.org", { includeMembers: false });
    await store.ensureLoaded("client-1", "!overflow-2:example.org", { includeMembers: false });
    await store.ensureLoaded("client-1", "!overflow-3:example.org", { includeMembers: false });

    const entries = useRoomPowerLevelTagsStore.getState().entries;
    // 1 active + MAX_INACTIVE_ROOM_ENTRIES inactive entries remain.
    expect(Object.keys(entries)).toHaveLength(MAX_INACTIVE_ROOM_ENTRIES + 1);
    expect(entries[roomPowerLevelTagsKey("client-1", "!active:example.org")]).toBeDefined();
    expect(entries[roomPowerLevelTagsKey("client-1", "!inactive-0:example.org")]).toBeDefined();
    expect(entries[roomPowerLevelTagsKey("client-1", "!inactive-1:example.org")]).toBeUndefined();
    expect(entries[roomPowerLevelTagsKey("client-1", "!inactive-2:example.org")]).toBeUndefined();
    expect(entries[roomPowerLevelTagsKey("client-1", "!inactive-3:example.org")]).toBeUndefined();
    expect(entries[roomPowerLevelTagsKey("client-1", "!overflow-3:example.org")]).toBeDefined();
  });

  it("caps inactive member lists by MAX_INACTIVE_MEMBER_LIST_ROOMS while preserving metadata on evicted rooms", async () => {
    const store = useRoomPowerLevelTagsStore.getState();

    for (let i = 0; i < MAX_INACTIVE_MEMBER_LIST_ROOMS; i += 1) {
      roomBridgeMocks.getRoomMembers.mockResolvedValueOnce([
        makeMember(`@user-${i}:example.org`, 0),
      ]);
      await store.ensureLoaded("client-1", `!member-room-${i}:example.org`, {
        includeMembers: true,
      });
    }

    // Touch room 0's member list cache so room 1 becomes the oldest inactive member list.
    await store.ensureLoaded("client-1", "!member-room-0:example.org", {
      includeMembers: true,
    });

    // Load 2 more inactive rooms with members to evict rooms 1 and 2's member lists only.
    for (let i = 0; i < 2; i += 1) {
      roomBridgeMocks.getRoomMembers.mockResolvedValueOnce([
        makeMember(`@extra-${i}:example.org`, 0),
      ]);
      await store.ensureLoaded("client-1", `!member-overflow-${i}:example.org`, {
        includeMembers: true,
      });
    }

    const entries = useRoomPowerLevelTagsStore.getState().entries;
    const retainedMemberRoomCount = Object.values(entries).filter(
      (entry) => entry.hasMembers || entry.members.length > 0,
    ).length;
    expect(retainedMemberRoomCount).toBe(MAX_INACTIVE_MEMBER_LIST_ROOMS);

    // Room 0 was refreshed and keeps both metadata and members.
    const room0 = entries[roomPowerLevelTagsKey("client-1", "!member-room-0:example.org")];
    expect(room0?.hasMeta).toBe(true);
    expect(room0?.hasMembers).toBe(true);
    expect(room0?.members).toHaveLength(1);

    // Rooms 1 and 2 dropped only their member lists while keeping powerLevels/rawTags/hasMeta intact.
    for (const evictedRoomId of ["!member-room-1:example.org", "!member-room-2:example.org"]) {
      const evicted = entries[roomPowerLevelTagsKey("client-1", evictedRoomId)];
      expect(evicted).toBeDefined();
      expect(evicted?.hasMeta).toBe(true);
      expect(evicted?.powerLevels).not.toBeNull();
      expect(evicted?.rawTags).not.toBeNull();
      expect(evicted?.hasMembers).toBe(false);
      expect(evicted?.members).toEqual([]);
    }

    // Overflow rooms retain both metadata and members.
    expect(
      entries[roomPowerLevelTagsKey("client-1", "!member-overflow-1:example.org")]?.hasMembers,
    ).toBe(true);
  });

  it("drops oversized inactive member lists immediately when closing the member sidebar while keeping metadata and active member rooms intact", async () => {
    const hugeMembers = Array.from({ length: MAX_INACTIVE_MEMBER_ROWS + 1 }, (_, i) =>
      makeMember(`@huge-${i}:example.org`, 0),
    );
    const activeHugeMembers = Array.from({ length: MAX_INACTIVE_MEMBER_ROWS + 5 }, (_, i) =>
      makeMember(`@active-huge-${i}:example.org`, 0),
    );

    roomBridgeMocks.getRoomMembers.mockImplementation(async (_clientId: string, roomId: string) => {
      if (roomId === "!huge:example.org") return hugeMembers;
      if (roomId === "!active-huge:example.org") return activeHugeMembers;
      return [makeMember("@small:example.org", 0)];
    });

    function ChatCaller({ roomId }: { roomId: string }) {
      useRoomPowerLevelTags("client-1", roomId);
      return null;
    }

    function MemberListCaller({ roomId }: { roomId: string }) {
      useRoomPowerLevelTags("client-1", roomId, { includeMembers: true });
      return null;
    }

    function Host({ showHugeMembers }: { showHugeMembers: boolean }) {
      return createElement(
        "div",
        null,
        createElement(ChatCaller, { roomId: "!huge:example.org" }),
        showHugeMembers ? createElement(MemberListCaller, { roomId: "!huge:example.org" }) : null,
        createElement(MemberListCaller, { roomId: "!active-huge:example.org" }),
      );
    }

    await act(async () => {
      root.render(createElement(Host, { showHugeMembers: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    const hugeKey = roomPowerLevelTagsKey("client-1", "!huge:example.org");
    const activeHugeKey = roomPowerLevelTagsKey("client-1", "!active-huge:example.org");
    expect(useRoomPowerLevelTagsStore.getState().entries[hugeKey]?.members).toHaveLength(
      MAX_INACTIVE_MEMBER_ROWS + 1,
    );
    expect(useRoomPowerLevelTagsStore.getState().entries[activeHugeKey]?.members).toHaveLength(
      MAX_INACTIVE_MEMBER_ROWS + 5,
    );

    // Close member sidebar on !huge while ChatCaller stays mounted on !huge and !active-huge stays open.
    await act(async () => {
      root.render(createElement(Host, { showHugeMembers: false }));
    });

    const hugeAfterClose = useRoomPowerLevelTagsStore.getState().entries[hugeKey];
    expect(hugeAfterClose?.hasMeta).toBe(true);
    expect(hugeAfterClose?.powerLevels).not.toBeNull();
    expect(hugeAfterClose?.rawTags).not.toBeNull();
    expect(hugeAfterClose?.hasMembers).toBe(false);
    expect(hugeAfterClose?.members).toEqual([]);

    // Active member-list consumer on !active-huge remains protected despite exceeding MAX_INACTIVE_MEMBER_ROWS.
    const activeHugeAfterClose = useRoomPowerLevelTagsStore.getState().entries[activeHugeKey];
    expect(activeHugeAfterClose?.hasMembers).toBe(true);
    expect(activeHugeAfterClose?.members).toHaveLength(MAX_INACTIVE_MEMBER_ROWS + 5);
  });

  it("does not grow internal key-epoch tracking on RoomUpdated for uncached rooms and fences in-flight fetches on clearClient", async () => {
    for (let i = 0; i < 50; i += 1) {
      handleRoomPowerLevelTagsRoomUpdated("client-1", `!uncached-${i}:example.org`);
    }
    expect(getRoomPowerLevelTagsKeyEpochCountForTests()).toBe(0);

    let resolveLevels!: (value: RoomPowerLevelState) => void;
    let resolveTags!: (value: RoomPowerLevelTags) => void;
    let resolveMembers!: (value: MemberInfo[]) => void;

    roomBridgeMocks.getRoomPowerLevels.mockImplementationOnce(
      () => new Promise<RoomPowerLevelState>((resolve) => { resolveLevels = resolve; }),
    );
    roomBridgeMocks.getRoomPowerLevelTags.mockImplementationOnce(
      () => new Promise<RoomPowerLevelTags>((resolve) => { resolveTags = resolve; }),
    );
    roomBridgeMocks.getRoomMembers.mockImplementationOnce(
      () => new Promise<MemberInfo[]>((resolve) => { resolveMembers = resolve; }),
    );

    const store = useRoomPowerLevelTagsStore.getState();
    const pending = store.ensureLoaded("client-1", "!inflight:example.org", {
      includeMembers: true,
    });

    // Invalidating while in-flight records a key epoch, then clearClient clears and fences it.
    handleRoomPowerLevelTagsRoomUpdated("client-1", "!inflight:example.org");
    expect(getRoomPowerLevelTagsKeyEpochCountForTests()).toBe(1);

    clearRoomPowerLevelTagsForClient("client-1");
    expect(getRoomPowerLevelTagsKeyEpochCountForTests()).toBe(0);

    resolveLevels(makePowerLevels());
    resolveTags(makeTags());
    resolveMembers([makeMember("@stale:example.org", 0)]);
    await pending;

    expect(
      useRoomPowerLevelTagsStore.getState().entries[
        roomPowerLevelTagsKey("client-1", "!inflight:example.org")
      ],
    ).toBeUndefined();
    expect(getRoomPowerLevelTagsKeyEpochCountForTests()).toBe(0);
  });
});
