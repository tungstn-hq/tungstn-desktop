// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  baseRoom,
  createRoomListHarness,
  roomListBridgeMocks,
  type RoomListTestHarness,
} from "../room-list-test-helpers";
import { RoomType, type Permissions, type RoomSummary } from "@/core/types";
import {
  fetchRoomPermissions,
  getCachedRoomPermissions,
  resetRoomPermissionsCache,
} from "@/features/permissions";
import { useVoiceStore } from "@/features/voice";
import { useRoomStore } from "@/stores/room-store";
import { invalidateWorkspace } from "@/stores/workspace-generation";
import {
  useVoipPermissionsWarm,
  VOIP_PERMISSIONS_WARM_CONCURRENCY,
  VOIP_PERMISSIONS_WARM_DEBOUNCE_MS,
  VOIP_PERMISSIONS_WARM_MAX_ROOMS,
  type UseVoipPermissionsWarmOptions,
} from "./use-voip-permissions-warm";

const DEFAULT_PERMISSIONS: Permissions = {
  can_ban: false,
  can_change_roles: false,
  can_change_visibility: false,
  can_edit_avatar: false,
  can_edit_children: false,
  can_edit_emoticons: false,
  can_edit_name: false,
  can_edit_topic: false,
  can_enable_e2ee: false,
  can_invite: true,
  can_join_voice: true,
  can_kick: false,
  can_pin_events: false,
  can_react: true,
  can_redact_others: false,
  can_redact_own: true,
  can_send_message: true,
  can_upgrade_room: false,
};

function voiceRoom(roomId: string, overrides: Partial<RoomSummary> = {}): RoomSummary {
  return baseRoom({
    room_id: roomId,
    display_name: `Voice ${roomId}`,
    room_type: RoomType.VoipRoom,
    membership: "Joined",
    ...overrides,
  });
}

function WarmHarness({
  rooms,
  options,
}: {
  rooms: readonly RoomSummary[];
  options?: UseVoipPermissionsWarmOptions;
}) {
  useVoipPermissionsWarm(rooms, options);
  return null;
}

describe("useVoipPermissionsWarm", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    roomListBridgeMocks.getRoomPermissions.mockReset();
    roomListBridgeMocks.getRoomPermissions.mockResolvedValue(DEFAULT_PERMISSIONS);
    resetRoomPermissionsCache();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    resetRoomPermissionsCache();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const renderHook = async (
    rooms: readonly RoomSummary[],
    options?: UseVoipPermissionsWarmOptions,
  ) => {
    await act(async () => {
      root.render(createElement(WarmHarness, { rooms, options }));
    });
  };

  it("debounces 200ms and cancels cleanly during rapid space/list switching", async () => {
    await renderHook([voiceRoom("!v1:example.com")]);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(VOIP_PERMISSIONS_WARM_DEBOUNCE_MS - 1);
    });
    expect(roomListBridgeMocks.getRoomPermissions).not.toHaveBeenCalled();

    // Switch space before debounce elapses.
    await renderHook([voiceRoom("!v2:example.com")]);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(VOIP_PERMISSIONS_WARM_DEBOUNCE_MS - 50);
    });
    expect(roomListBridgeMocks.getRoomPermissions).not.toHaveBeenCalled();

    // Switch again before debounce elapses.
    await renderHook([voiceRoom("!v3:example.com")]);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(VOIP_PERMISSIONS_WARM_DEBOUNCE_MS);
    });

    expect(roomListBridgeMocks.getRoomPermissions).toHaveBeenCalledTimes(1);
    expect(roomListBridgeMocks.getRoomPermissions).toHaveBeenCalledWith(
      "client-1",
      "!v3:example.com",
    );
    expect(getCachedRoomPermissions("client-1", "!v3:example.com")?.status).toBe("ready");
    expect(getCachedRoomPermissions("client-1", "!v1:example.com")).toBeUndefined();
    expect(getCachedRoomPermissions("client-1", "!v2:example.com")).toBeUndefined();
  });

  it("warms only joined non-upgraded VoipRoom rooms, skips cached/loading entries, and caps at 12", async () => {
    const loadingResolvers: Array<(value: Permissions) => void> = [];
    roomListBridgeMocks.getRoomPermissions.mockImplementation(
      (_clientId: string, roomId: string) => {
        if (roomId === "!v-loading:example.com") {
          return new Promise<Permissions>((resolve) => {
            loadingResolvers.push(resolve);
          });
        }
        return Promise.resolve(DEFAULT_PERMISSIONS);
      },
    );

    await fetchRoomPermissions("client-1", "!v-ready:example.com");
    void fetchRoomPermissions("client-1", "!v-loading:example.com");
    expect(getCachedRoomPermissions("client-1", "!v-ready:example.com")?.status).toBe("ready");
    expect(getCachedRoomPermissions("client-1", "!v-loading:example.com")?.status).toBe("loading");
    roomListBridgeMocks.getRoomPermissions.mockClear();

    const rooms: RoomSummary[] = [
      baseRoom({ room_id: "!text:example.com", room_type: RoomType.Default }),
      voiceRoom("!v-invited:example.com", { membership: "Invited" }),
      voiceRoom("!v-left:example.com", { membership: "Left" }),
      voiceRoom("!v-upgraded:example.com", {
        upgrade: {
          predecessor_room_id: null,
          successor_room_id: "!v-new:example.com",
          successor_reason: "upgraded",
        },
      }),
      voiceRoom("!v-ready:example.com"),
      voiceRoom("!v-loading:example.com"),
      ...Array.from({ length: VOIP_PERMISSIONS_WARM_MAX_ROOMS + 3 }, (_, index) =>
        voiceRoom(`!v-${index + 1}:example.com`),
      ),
    ];

    await renderHook(rooms);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(VOIP_PERMISSIONS_WARM_DEBOUNCE_MS);
    });

    const fetchedRoomIds = roomListBridgeMocks.getRoomPermissions.mock.calls.map(
      ([, roomId]) => roomId,
    );
    // The cap applies to eligible joined voice rooms (first 12 include !v-ready and !v-loading,
    // which are skipped because they are already ready/loading, leaving 10 uncached rooms).
    expect(fetchedRoomIds).toHaveLength(VOIP_PERMISSIONS_WARM_MAX_ROOMS - 2);
    expect(fetchedRoomIds).toEqual(
      Array.from({ length: VOIP_PERMISSIONS_WARM_MAX_ROOMS - 2 }, (_, index) => `!v-${index + 1}:example.com`),
    );
    expect(fetchedRoomIds).not.toContain("!text:example.com");
    expect(fetchedRoomIds).not.toContain("!v-invited:example.com");
    expect(fetchedRoomIds).not.toContain("!v-left:example.com");
    expect(fetchedRoomIds).not.toContain("!v-upgraded:example.com");
    expect(fetchedRoomIds).not.toContain("!v-ready:example.com");
    expect(fetchedRoomIds).not.toContain("!v-loading:example.com");
    loadingResolvers.forEach((resolve) => resolve(DEFAULT_PERMISSIONS));
  });

  it("skips warming when disabled or when document.hidden is true", async () => {
    await renderHook([voiceRoom("!v-disabled:example.com")], { enabled: false });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(VOIP_PERMISSIONS_WARM_DEBOUNCE_MS);
    });
    expect(roomListBridgeMocks.getRoomPermissions).not.toHaveBeenCalled();

    const hiddenSpy = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    await renderHook([voiceRoom("!v-hidden:example.com")], { enabled: true });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(VOIP_PERMISSIONS_WARM_DEBOUNCE_MS);
    });
    expect(roomListBridgeMocks.getRoomPermissions).not.toHaveBeenCalled();
    hiddenSpy.mockRestore();
  });

  it("skips warming when started hidden and warms visible VoIP rooms once visibilitychange flips visible", async () => {
    let hidden = true;
    const hiddenSpy = vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);

    await renderHook([voiceRoom("!v-wake-1:example.com"), voiceRoom("!v-wake-2:example.com")]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(VOIP_PERMISSIONS_WARM_DEBOUNCE_MS + 100);
    });
    expect(roomListBridgeMocks.getRoomPermissions).not.toHaveBeenCalled();

    // Window becomes visible -> triggers debounced warming without re-rendering props.
    await act(async () => {
      hidden = false;
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(VOIP_PERMISSIONS_WARM_DEBOUNCE_MS - 1);
    });
    expect(roomListBridgeMocks.getRoomPermissions).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });

    expect(roomListBridgeMocks.getRoomPermissions).toHaveBeenCalledTimes(2);
    expect(roomListBridgeMocks.getRoomPermissions).toHaveBeenCalledWith(
      "client-1",
      "!v-wake-1:example.com",
    );
    expect(roomListBridgeMocks.getRoomPermissions).toHaveBeenCalledWith(
      "client-1",
      "!v-wake-2:example.com",
    );
    expect(getCachedRoomPermissions("client-1", "!v-wake-1:example.com")?.status).toBe("ready");
    expect(getCachedRoomPermissions("client-1", "!v-wake-2:example.com")?.status).toBe("ready");
    hiddenSpy.mockRestore();
  });

  it("stops mid-batch with bounded concurrency when workspaceGeneration advances", async () => {
    const resolvers = new Map<string, (value: Permissions) => void>();
    let inFlight = 0;
    let maxInFlight = 0;

    roomListBridgeMocks.getRoomPermissions.mockImplementation(
      (_clientId: string, roomId: string) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        return new Promise<Permissions>((resolve) => {
          resolvers.set(roomId, (value) => {
            inFlight -= 1;
            resolve(value);
          });
        });
      },
    );

    await renderHook([
      voiceRoom("!v1:example.com"),
      voiceRoom("!v2:example.com"),
      voiceRoom("!v3:example.com"),
      voiceRoom("!v4:example.com"),
    ]);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(VOIP_PERMISSIONS_WARM_DEBOUNCE_MS);
    });

    expect(maxInFlight).toBe(VOIP_PERMISSIONS_WARM_CONCURRENCY);
    expect(roomListBridgeMocks.getRoomPermissions).toHaveBeenCalledTimes(
      VOIP_PERMISSIONS_WARM_CONCURRENCY,
    );

    // Advance workspace generation before resolving in-flight requests.
    invalidateWorkspace();

    await act(async () => {
      resolvers.get("!v1:example.com")?.(DEFAULT_PERMISSIONS);
      resolvers.get("!v2:example.com")?.(DEFAULT_PERMISSIONS);
      await Promise.resolve();
      await Promise.resolve();
    });

    // Remaining rooms (!v3, !v4) must not be fetched after generation changed.
    expect(roomListBridgeMocks.getRoomPermissions).toHaveBeenCalledTimes(
      VOIP_PERMISSIONS_WARM_CONCURRENCY,
    );
  });

  it("stops mid-batch when the component unmounts", async () => {
    const resolvers = new Map<string, (value: Permissions) => void>();
    roomListBridgeMocks.getRoomPermissions.mockImplementation(
      (_clientId: string, roomId: string) =>
        new Promise<Permissions>((resolve) => {
          resolvers.set(roomId, resolve);
        }),
    );

    await renderHook([
      voiceRoom("!v1:example.com"),
      voiceRoom("!v2:example.com"),
      voiceRoom("!v3:example.com"),
    ]);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(VOIP_PERMISSIONS_WARM_DEBOUNCE_MS);
    });

    expect(roomListBridgeMocks.getRoomPermissions).toHaveBeenCalledTimes(
      VOIP_PERMISSIONS_WARM_CONCURRENCY,
    );

    await act(async () => {
      root.unmount();
    });

    await act(async () => {
      resolvers.get("!v1:example.com")?.(DEFAULT_PERMISSIONS);
      resolvers.get("!v2:example.com")?.(DEFAULT_PERMISSIONS);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(roomListBridgeMocks.getRoomPermissions).toHaveBeenCalledTimes(
      VOIP_PERMISSIONS_WARM_CONCURRENCY,
    );
  });

  it("absorbs transient permission errors and continues warming remaining voice rooms", async () => {
    roomListBridgeMocks.getRoomPermissions.mockImplementation(
      (_clientId: string, roomId: string) => {
        if (roomId === "!v1:example.com") {
          return Promise.reject(new Error("transient ipc error"));
        }
        return Promise.resolve(DEFAULT_PERMISSIONS);
      },
    );

    await renderHook([
      voiceRoom("!v1:example.com"),
      voiceRoom("!v2:example.com"),
      voiceRoom("!v3:example.com"),
    ]);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(VOIP_PERMISSIONS_WARM_DEBOUNCE_MS);
    });

    expect(getCachedRoomPermissions("client-1", "!v1:example.com")?.status).toBe("error");
    expect(getCachedRoomPermissions("client-1", "!v2:example.com")?.status).toBe("ready");
    expect(getCachedRoomPermissions("client-1", "!v3:example.com")?.status).toBe("ready");
  });
});

describe("RoomList voice permission pre-hydration integration", () => {
  let harness: RoomListTestHarness;

  beforeEach(() => {
    vi.useFakeTimers();
    harness = createRoomListHarness();
  });

  afterEach(async () => {
    await harness.cleanup();
    vi.useRealTimers();
  });

  it("hits cached permissions synchronously on voice room click after 200ms pre-hydration", async () => {
    await act(async () => {
      harness.renderRoomList();
    });

    // Advance past the 200ms debounce so RoomList pre-hydrates !voice:example.com.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(VOIP_PERMISSIONS_WARM_DEBOUNCE_MS);
    });

    expect(getCachedRoomPermissions("client-1", "!voice:example.com")?.status).toBe("ready");
    const callsAfterWarm = roomListBridgeMocks.getRoomPermissions.mock.calls.filter(
      ([, roomId]) => roomId === "!voice:example.com",
    ).length;
    expect(callsAfterWarm).toBe(1);

    const voiceButton = Array.from(harness.container.querySelectorAll<HTMLButtonElement>("button"))
      .find((button) => button.textContent?.includes("Voice Lounge"));
    expect(voiceButton).toBeDefined();

    // Click should join synchronously without issuing another getRoomPermissions IPC call.
    await act(async () => {
      voiceButton!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(useRoomStore.getState().activeRoomId).toBe("!voice:example.com");
    expect(useVoiceStore.getState().joinRoom).toHaveBeenCalledWith(
      "client-1",
      "!voice:example.com",
    );
    const callsAfterClick = roomListBridgeMocks.getRoomPermissions.mock.calls.filter(
      ([, roomId]) => roomId === "!voice:example.com",
    ).length;
    expect(callsAfterClick).toBe(1);
  });
});
