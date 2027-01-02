// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MemberPresence,
  MemberRole,
  type AppEvent,
  type MemberInfo,
  type RoomPowerLevelState,
  type RoomPowerLevelTags,
} from "@/core/types";
import {
  useRoomPowerLevelTags,
  type UseRoomPowerLevelTagsResult,
} from "./use-room-power-level-tags";
import {
  ROOM_POWER_LEVEL_TAGS_REFRESH_DEBOUNCE_MS,
  clearRoomPowerLevelTagsForClient,
  resetRoomPowerLevelTagsCache,
} from "../state/room-power-level-tags-store";

const subscribers = vi.hoisted(() => new Set<(event: AppEvent) => void>());

const roomBridgeMocks = vi.hoisted(() => ({
  getRoomMembers: vi.fn(),
  getRoomPowerLevels: vi.fn(),
  getRoomPowerLevelTags: vi.fn(),
}));

const spaceBridgeMocks = vi.hoisted(() => ({
  getSpaceMembers: vi.fn(),
}));

vi.mock("@/core/bridge/events", () => ({
  onCoreEvent: (listener: (event: AppEvent) => void) => {
    subscribers.add(listener);
    return () => {
      subscribers.delete(listener);
    };
  },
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
    subscribers.clear();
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
      for (const listener of subscribers) {
        listener({ domain: "RoomUpdated", payload: { client_id: "client-1", room_id: "!room:example.org" } });
        listener({ domain: "RoomUpdated", payload: { client_id: "client-1", room_id: "!room:example.org" } });
        listener({ domain: "RoomUpdated", payload: { client_id: "client-1", room_id: "!room:example.org" } });
      }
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
});
