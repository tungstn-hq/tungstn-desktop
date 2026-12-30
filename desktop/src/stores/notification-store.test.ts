// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SpaceNotificationUpdateResult } from "@/core/types";

const mocks = vi.hoisted(() => ({
  getNotificationState: vi.fn(),
  getRooms: vi.fn(),
  setRoomNotificationSetting: vi.fn(),
  setSpaceNotificationSetting: vi.fn(),
  toastLoading: vi.fn(),
  toastSuccess: vi.fn(),
  toastInfo: vi.fn(),
  toastWarning: vi.fn(),
  toastError: vi.fn(),
  toastDismiss: vi.fn(),
}));

vi.mock("@/core/bridge/rooms", async () => {
  const actual = await vi.importActual<typeof import("@/core/bridge/rooms")>(
    "@/core/bridge/rooms",
  );
  return {
    ...actual,
    getNotificationState: mocks.getNotificationState,
    getRooms: mocks.getRooms,
    setRoomNotificationSetting: mocks.setRoomNotificationSetting,
  };
});

vi.mock("@/core/bridge/spaces", async () => {
  const actual = await vi.importActual<typeof import("@/core/bridge/spaces")>(
    "@/core/bridge/spaces",
  );
  return {
    ...actual,
    setSpaceNotificationSetting: mocks.setSpaceNotificationSetting,
  };
});

vi.mock("sonner", () => ({
  toast: {
    loading: mocks.toastLoading,
    success: mocks.toastSuccess,
    info: mocks.toastInfo,
    warning: mocks.toastWarning,
    error: mocks.toastError,
    dismiss: mocks.toastDismiss,
  },
}));

import {
  roomUnreadKey,
  SPACE_NOTIFICATION_PROGRESS_TOAST_DELAY_MS,
  spaceUnreadKey,
  useNotificationStore,
} from "./notification-store";

function makeResult(
  overrides: Partial<SpaceNotificationUpdateResult> = {},
): SpaceNotificationUpdateResult {
  return {
    client_id: "client-1",
    space_id: "!eng:example.org",
    mode: "DontNotify",
    total_rooms: 4,
    updated_rooms: 4,
    unchanged_rooms: 0,
    failed_rooms: 0,
    cancelled: false,
    ...overrides,
  };
}

describe("useNotificationStore space-wide notifications", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.getNotificationState.mockReset().mockResolvedValue({ rooms: [], spaces: [] });
    mocks.getRooms.mockReset().mockResolvedValue([]);
    mocks.setRoomNotificationSetting.mockReset().mockResolvedValue(undefined);
    mocks.setSpaceNotificationSetting.mockReset();
    mocks.toastLoading.mockReset();
    mocks.toastSuccess.mockReset();
    mocks.toastInfo.mockReset();
    mocks.toastWarning.mockReset();
    mocks.toastError.mockReset();
    mocks.toastDismiss.mockReset();
    useNotificationStore.getState().reset();
  });

  afterEach(() => {
    useNotificationStore.getState().reset();
    vi.useRealTimers();
  });

  it("mirrors rail space_notifications guarded by per-client generation and badgeRevision and resets on clearClient", () => {
    const store = useNotificationStore.getState();
    const key = spaceUnreadKey("client-1", "!eng:example.org");

    store.applySpaceRailNotifications(
      "client-1",
      1,
      5,
      { "!eng:example.org": { mode: "Muted", joined_room_count: 3, all_default: false } },
      { "!eng:example.org": { unread: 0, highlights: 0 } },
    );
    expect(useNotificationStore.getState().spaceNotifications[key]).toMatchObject({
      notification_mode: "Muted",
      joined_room_count: 3,
      all_default: false,
    });

    // Older badgeRevision in same generation is ignored.
    store.applySpaceRailNotifications("client-1", 1, 4, {
      "!eng:example.org": { mode: "AllMessages", joined_room_count: 3, all_default: true },
    });
    expect(useNotificationStore.getState().spaceNotifications[key]?.notification_mode).toBe("Muted");

    // Duplicate badgeRevision in same generation is ignored.
    store.applySpaceRailNotifications("client-1", 1, 5, {
      "!eng:example.org": { mode: "AllMessages", joined_room_count: 3, all_default: true },
    });
    expect(useNotificationStore.getState().spaceNotifications[key]?.notification_mode).toBe("Muted");

    // Higher badgeRevision updates cleanly.
    store.applySpaceRailNotifications("client-1", 1, 6, {
      "!eng:example.org": { mode: "Mixed", joined_room_count: 3, all_default: false },
    });
    expect(useNotificationStore.getState().spaceNotifications[key]?.notification_mode).toBe("Mixed");

    // Older generation is ignored even with higher revision.
    store.applySpaceRailNotifications("client-1", 0, 99, {
      "!eng:example.org": { mode: "Empty", joined_room_count: 0, all_default: true },
    });
    expect(useNotificationStore.getState().spaceNotifications[key]?.notification_mode).toBe("Mixed");

    // Higher generation resets revision floor and applies.
    store.applySpaceRailNotifications("client-1", 2, 0, {
      "!eng:example.org": { mode: "MentionsOnly", joined_room_count: 2, all_default: false },
    });
    expect(useNotificationStore.getState().spaceNotifications[key]?.notification_mode).toBe("MentionsOnly");

    // clearClient removes client-1 entries and resets its revision guard without touching client-2.
    const otherKey = spaceUnreadKey("client-2", "!other:example.org");
    store.applySpaceRailNotifications("client-2", 1, 1, {
      "!other:example.org": { mode: "Muted", joined_room_count: 1, all_default: false },
    });
    store.clearClient("client-1");
    expect(useNotificationStore.getState().spaceNotifications[key]).toBeUndefined();
    expect(useNotificationStore.getState().spaceNotifications[otherKey]?.notification_mode).toBe("Muted");

    // After clearClient, client-1 accepts generation 1 / revision 0 again.
    store.applySpaceRailNotifications("client-1", 1, 0, {
      "!eng:example.org": { mode: "AllMessages", joined_room_count: 1, all_default: true },
    });
    expect(useNotificationStore.getState().spaceNotifications[key]?.notification_mode).toBe("AllMessages");
  });

  it("skips loading toast on fast completion (<350ms), refreshes rooms and notifications, and shows success toast", async () => {
    mocks.setSpaceNotificationSetting.mockResolvedValue(makeResult({ updated_rooms: 3 }));

    await useNotificationStore
      .getState()
      .setSpaceNotificationSetting("client-1", "!eng:example.org", "Engineering", "DontNotify");

    vi.advanceTimersByTime(SPACE_NOTIFICATION_PROGRESS_TOAST_DELAY_MS + 100);

    expect(mocks.toastLoading).not.toHaveBeenCalled();
    expect(mocks.toastSuccess).toHaveBeenCalledWith(
      "Muted Engineering (3 rooms)",
      { id: "space-notify:client-1:!eng:example.org" },
    );
    expect(mocks.getRooms).toHaveBeenCalledWith("client-1");
    expect(mocks.getNotificationState).toHaveBeenCalledWith("client-1");
    expect(useNotificationStore.getState().pendingSpaceNotifications).toEqual({});
  });

  it("delays loading toast by 350ms, updates progress in-place, and ignores stale operation_id frames", async () => {
    let resolveRpc!: (value: SpaceNotificationUpdateResult) => void;
    mocks.setSpaceNotificationSetting.mockReturnValue(
      new Promise<SpaceNotificationUpdateResult>((resolve) => {
        resolveRpc = resolve;
      }),
    );

    const promise = useNotificationStore
      .getState()
      .setSpaceNotificationSetting("client-1", "!eng:example.org", "Engineering", "MentionsOnly");

    const key = spaceUnreadKey("client-1", "!eng:example.org");
    expect(useNotificationStore.getState().pendingSpaceNotifications[key]?.mode).toBe("MentionsOnly");

    // Progress frame arrives before 350ms -> store updates, toast not shown yet.
    useNotificationStore.getState().applySpaceNotificationUpdateProgress({
      client_id: "client-1",
      space_id: "!eng:example.org",
      operation_id: 10,
      mode: "MentionsOnly",
      total_rooms: 5,
      completed_rooms: 1,
      failed_rooms: 0,
      done: false,
    });
    expect(mocks.toastLoading).not.toHaveBeenCalled();

    // At 350ms, loading toast opens with current progress counts.
    vi.advanceTimersByTime(SPACE_NOTIFICATION_PROGRESS_TOAST_DELAY_MS);
    expect(mocks.toastLoading).toHaveBeenCalledTimes(1);
    expect(mocks.toastLoading).toHaveBeenLastCalledWith(
      "Updating Engineering… (1/5)",
      { id: "space-notify:client-1:!eng:example.org" },
    );

    // Stale lower operation_id frame is ignored.
    useNotificationStore.getState().applySpaceNotificationUpdateProgress({
      client_id: "client-1",
      space_id: "!eng:example.org",
      operation_id: 9,
      mode: "MentionsOnly",
      total_rooms: 5,
      completed_rooms: 4,
      failed_rooms: 0,
      done: false,
    });
    expect(useNotificationStore.getState().pendingSpaceNotifications[key]?.completedRooms).toBe(1);
    expect(mocks.toastLoading).toHaveBeenCalledTimes(1);

    // Newer progress frame updates toast in-place.
    useNotificationStore.getState().applySpaceNotificationUpdateProgress({
      client_id: "client-1",
      space_id: "!eng:example.org",
      operation_id: 10,
      mode: "MentionsOnly",
      total_rooms: 5,
      completed_rooms: 3,
      failed_rooms: 0,
      done: false,
    });
    expect(mocks.toastLoading).toHaveBeenCalledTimes(2);
    expect(mocks.toastLoading).toHaveBeenLastCalledWith(
      "Updating Engineering… (3/5)",
      { id: "space-notify:client-1:!eng:example.org" },
    );

    resolveRpc(makeResult({ mode: "MentionsOnly", total_rooms: 5, updated_rooms: 5 }));
    await promise;

    expect(mocks.toastSuccess).toHaveBeenCalledWith(
      "Engineering set to mentions only (5 rooms)",
      { id: "space-notify:client-1:!eng:example.org" },
    );
    expect(useNotificationStore.getState().pendingSpaceNotifications[key]).toBeUndefined();
  });

  it("dismisses toast quietly on cancelled result and informs on empty or already-set spaces", async () => {
    mocks.setSpaceNotificationSetting.mockResolvedValueOnce(makeResult({ cancelled: true }));
    await useNotificationStore
      .getState()
      .setSpaceNotificationSetting("client-1", "!eng:example.org", "Engineering", "DontNotify");
    expect(mocks.toastDismiss).toHaveBeenCalledWith("space-notify:client-1:!eng:example.org");
    expect(mocks.toastSuccess).not.toHaveBeenCalled();

    mocks.setSpaceNotificationSetting.mockResolvedValueOnce(
      makeResult({ total_rooms: 0, updated_rooms: 0 }),
    );
    await useNotificationStore
      .getState()
      .setSpaceNotificationSetting("client-1", "!eng:example.org", "Engineering", "DontNotify");
    expect(mocks.toastInfo).toHaveBeenCalledWith(
      "No joined rooms in Engineering to update.",
      { id: "space-notify:client-1:!eng:example.org" },
    );

    mocks.setSpaceNotificationSetting.mockResolvedValueOnce(
      makeResult({ total_rooms: 3, updated_rooms: 0, unchanged_rooms: 3 }),
    );
    await useNotificationStore
      .getState()
      .setSpaceNotificationSetting("client-1", "!eng:example.org", "Engineering", "DontNotify");
    expect(mocks.toastSuccess).toHaveBeenCalledWith(
      "Engineering already uses this setting.",
      { id: "space-notify:client-1:!eng:example.org" },
    );
  });

  it("shows warning with Retry button on partial failure and error with Retry button on total failure or RPC throw", async () => {
    mocks.setSpaceNotificationSetting.mockResolvedValueOnce(
      makeResult({ total_rooms: 5, updated_rooms: 3, failed_rooms: 2 }),
    );
    await useNotificationStore
      .getState()
      .setSpaceNotificationSetting("client-1", "!eng:example.org", "Engineering", "DontNotify");

    expect(mocks.toastWarning).toHaveBeenCalledTimes(1);
    const [warningMessage, warningOpts] = mocks.toastWarning.mock.calls[0]!;
    expect(warningMessage).toBe("Updated 3 of 5 rooms in Engineering (2 failed).");
    expect(warningOpts.action?.label).toBe("Retry");

    // Clicking Retry re-invokes setSpaceNotificationSetting.
    mocks.setSpaceNotificationSetting.mockResolvedValueOnce(
      makeResult({ total_rooms: 5, updated_rooms: 2, unchanged_rooms: 3, failed_rooms: 0 }),
    );
    warningOpts.action.onClick();
    await vi.waitFor(() => {
      expect(mocks.setSpaceNotificationSetting).toHaveBeenCalledTimes(2);
    });

    // Total failure -> toast.error + Retry.
    mocks.setSpaceNotificationSetting.mockResolvedValueOnce(
      makeResult({ total_rooms: 2, updated_rooms: 0, failed_rooms: 2 }),
    );
    await useNotificationStore
      .getState()
      .setSpaceNotificationSetting("client-1", "!eng:example.org", "Engineering", "Notify");
    expect(mocks.toastError).toHaveBeenCalledWith(
      "Couldn't update notifications for Engineering (2 rooms failed).",
      expect.objectContaining({
        id: "space-notify:client-1:!eng:example.org",
        action: expect.objectContaining({ label: "Retry" }),
      }),
    );

    // Thrown RPC error -> toast.error + Retry.
    mocks.setSpaceNotificationSetting.mockRejectedValueOnce(new Error("Homeserver unavailable"));
    await useNotificationStore
      .getState()
      .setSpaceNotificationSetting("client-1", "!eng:example.org", "Engineering", "Default");
    expect(mocks.toastError).toHaveBeenLastCalledWith(
      "Homeserver unavailable",
      expect.objectContaining({
        id: "space-notify:client-1:!eng:example.org",
        action: expect.objectContaining({ label: "Retry" }),
      }),
    );
  });

  it("keeps newer superseding operation active when the superseded call resolves cancelled", async () => {
    let resolveFirst!: (value: SpaceNotificationUpdateResult) => void;
    let resolveSecond!: (value: SpaceNotificationUpdateResult) => void;
    mocks.setSpaceNotificationSetting
      .mockReturnValueOnce(new Promise<SpaceNotificationUpdateResult>((resolve) => {
        resolveFirst = resolve;
      }))
      .mockReturnValueOnce(new Promise<SpaceNotificationUpdateResult>((resolve) => {
        resolveSecond = resolve;
      }));

    const firstPromise = useNotificationStore
      .getState()
      .setSpaceNotificationSetting("client-1", "!eng:example.org", "Engineering", "DontNotify");
    const secondPromise = useNotificationStore
      .getState()
      .setSpaceNotificationSetting("client-1", "!eng:example.org", "Engineering", "Notify");

    resolveFirst(makeResult({ cancelled: true, mode: "DontNotify" }));
    await firstPromise;

    const key = spaceUnreadKey("client-1", "!eng:example.org");
    expect(useNotificationStore.getState().pendingSpaceNotifications[key]?.mode).toBe("Notify");
    expect(mocks.toastDismiss).not.toHaveBeenCalled();

    resolveSecond(makeResult({ mode: "Notify", updated_rooms: 4 }));
    await secondPromise;

    expect(useNotificationStore.getState().pendingSpaceNotifications[key]).toBeUndefined();
    expect(mocks.toastSuccess).toHaveBeenCalledWith(
      "Engineering set to all messages (4 rooms)",
      { id: "space-notify:client-1:!eng:example.org" },
    );
  });

  it("zeroes stale unread/highlight counts when muted or omitted from rail spaceUnread while preserving non-rail subspaces", () => {
    const store = useNotificationStore.getState();
    const rootKey = spaceUnreadKey("client-1", "!eng:example.org");
    const deepKey = spaceUnreadKey("client-1", "!deep:example.org");

    store.syncState({
      rooms: [],
      spaces: [
        {
          client_id: "client-1",
          space_id: "!eng:example.org",
          unread_count: 5,
          notification_count: 5,
          highlight_count: 2,
          joined_room_count: 3,
          notification_mode: "AllMessages",
          all_default: true,
        },
        {
          client_id: "client-1",
          space_id: "!deep:example.org",
          unread_count: 4,
          notification_count: 4,
          highlight_count: 1,
          joined_room_count: 2,
          notification_mode: "AllMessages",
          all_default: true,
        },
      ],
    });

    // Rail snapshot omits zeroed rail spaces from `spaceUnread` (`{}`) and lists only rail space IDs.
    store.applySpaceRailNotifications(
      "client-1",
      1,
      1,
      {
        "!eng:example.org": { mode: "Muted", joined_room_count: 3, all_default: false },
        "!deep:example.org": { mode: "AllMessages", joined_room_count: 2, all_default: true },
      },
      {},
      new Set(["!eng:example.org"]),
    );

    expect(useNotificationStore.getState().spaceNotifications[rootKey]).toMatchObject({
      unread_count: 0,
      notification_count: 0,
      highlight_count: 0,
      notification_mode: "Muted",
    });
    expect(useNotificationStore.getState().spaceUnread[rootKey]).toEqual({
      unread: 0,
      highlights: 0,
    });
    // Non-rail depth-2+ subspace preserves counts when still unmuted.
    expect(useNotificationStore.getState().spaceNotifications[deepKey]).toMatchObject({
      unread_count: 4,
      highlight_count: 1,
      notification_mode: "AllMessages",
    });

    // When a rail space switches to MentionsOnly with 0 highlights, omission from `spaceUnread` zeroes it.
    store.applySpaceRailNotifications(
      "client-1",
      1,
      2,
      {
        "!eng:example.org": { mode: "MentionsOnly", joined_room_count: 3, all_default: false },
        "!deep:example.org": { mode: "Muted", joined_room_count: 2, all_default: false },
      },
      {},
    );
    expect(useNotificationStore.getState().spaceNotifications[rootKey]).toMatchObject({
      unread_count: 0,
      highlight_count: 0,
      notification_mode: "MentionsOnly",
    });
    // Muting even a non-rail depth-2+ subspace zeroes its counts immediately.
    expect(useNotificationStore.getState().spaceNotifications[deepKey]).toMatchObject({
      unread_count: 0,
      highlight_count: 0,
      notification_mode: "Muted",
    });
  });

  it("ignores superseded same-mode cancellation frames during rapid A -> B -> A switching", async () => {
    let resolveOp1!: (value: SpaceNotificationUpdateResult) => void;
    let resolveOp2!: (value: SpaceNotificationUpdateResult) => void;
    let resolveOp3!: (value: SpaceNotificationUpdateResult) => void;
    mocks.setSpaceNotificationSetting
      .mockReturnValueOnce(new Promise<SpaceNotificationUpdateResult>((r) => { resolveOp1 = r; }))
      .mockReturnValueOnce(new Promise<SpaceNotificationUpdateResult>((r) => { resolveOp2 = r; }))
      .mockReturnValueOnce(new Promise<SpaceNotificationUpdateResult>((r) => { resolveOp3 = r; }));

    const p1 = useNotificationStore
      .getState()
      .setSpaceNotificationSetting("client-1", "!eng:example.org", "Engineering", "DontNotify");
    const p2 = useNotificationStore
      .getState()
      .setSpaceNotificationSetting("client-1", "!eng:example.org", "Engineering", "MentionsOnly");
    const p3 = useNotificationStore
      .getState()
      .setSpaceNotificationSetting("client-1", "!eng:example.org", "Engineering", "DontNotify");

    const key = spaceUnreadKey("client-1", "!eng:example.org");

    // op1's cancellation done frame matches op3's mode ("DontNotify") but must not bind op3.
    useNotificationStore.getState().applySpaceNotificationUpdateProgress({
      client_id: "client-1",
      space_id: "!eng:example.org",
      operation_id: 1,
      mode: "DontNotify",
      total_rooms: 10,
      completed_rooms: 2,
      failed_rooms: 0,
      done: true,
    });
    expect(useNotificationStore.getState().pendingSpaceNotifications[key]).toMatchObject({
      mode: "DontNotify",
      operationId: null,
      completedRooms: 0,
    });

    // op3's own progress frame binds cleanly to operation_id 3.
    useNotificationStore.getState().applySpaceNotificationUpdateProgress({
      client_id: "client-1",
      space_id: "!eng:example.org",
      operation_id: 3,
      mode: "DontNotify",
      total_rooms: 10,
      completed_rooms: 4,
      failed_rooms: 0,
      done: false,
    });
    expect(useNotificationStore.getState().pendingSpaceNotifications[key]).toMatchObject({
      operationId: 3,
      completedRooms: 4,
      totalRooms: 10,
    });

    resolveOp1(makeResult({ cancelled: true, mode: "DontNotify" }));
    resolveOp2(makeResult({ cancelled: true, mode: "MentionsOnly" }));
    resolveOp3(makeResult({ mode: "DontNotify", total_rooms: 10, updated_rooms: 10 }));
    await Promise.all([p1, p2, p3]);
    expect(useNotificationStore.getState().pendingSpaceNotifications[key]).toBeUndefined();
  });

  it("coalesces burst hydrate calls per client into a single in-flight request plus at most one trailing refresh", async () => {
    let resolveFirst!: (value: { rooms: []; spaces: [] }) => void;
    let resolveSecond!: (value: { rooms: []; spaces: [] }) => void;
    mocks.getNotificationState
      .mockReturnValueOnce(new Promise((resolve) => { resolveFirst = resolve; }))
      .mockReturnValueOnce(new Promise((resolve) => { resolveSecond = resolve; }));

    const calls = [
      useNotificationStore.getState().hydrate("client-1"),
      useNotificationStore.getState().hydrate("client-1"),
      useNotificationStore.getState().hydrate("client-1"),
      useNotificationStore.getState().hydrate("client-1"),
      useNotificationStore.getState().hydrate("client-1"),
    ];

    expect(mocks.getNotificationState).toHaveBeenCalledTimes(1);

    resolveFirst({ rooms: [], spaces: [] });
    await vi.waitFor(() => {
      expect(mocks.getNotificationState).toHaveBeenCalledTimes(2);
    });

    resolveSecond({ rooms: [], spaces: [] });
    await Promise.all(calls);
    expect(mocks.getNotificationState).toHaveBeenCalledTimes(2);
  });

  it("preserves depth-2+ subspace counts before railSpaceIds are seeded and respects clear() without wiping newer reruns", async () => {
    const store = useNotificationStore.getState();
    const deepKey = spaceUnreadKey("client-1", "!deep:example.org");

    store.syncState({
      rooms: [],
      spaces: [
        {
          client_id: "client-1",
          space_id: "!deep:example.org",
          unread_count: 5,
          notification_count: 5,
          highlight_count: 2,
          joined_room_count: 2,
          notification_mode: "AllMessages",
          all_default: true,
        },
      ],
    });

    // Before railSpaceIds is seeded, SpaceRailBadgesUpdated omitting !deep from spaceUnread must NOT zero it.
    store.applySpaceRailNotifications(
      "client-1",
      1,
      1,
      { "!deep:example.org": { mode: "AllMessages", joined_room_count: 2, all_default: true } },
      {},
    );
    expect(useNotificationStore.getState().spaceNotifications[deepKey]).toMatchObject({
      unread_count: 5,
      highlight_count: 2,
    });

    // Clearing client while runner1 is in flight must not let runner1's finally drop runner2's queued rerun.
    let resolveOld!: (value: { rooms: []; spaces: [] }) => void;
    let resolveNew1!: (value: { rooms: []; spaces: [] }) => void;
    let resolveNew2!: (value: { rooms: []; spaces: [] }) => void;
    mocks.getNotificationState
      .mockReset()
      .mockReturnValueOnce(new Promise((resolve) => { resolveOld = resolve; }))
      .mockReturnValueOnce(new Promise((resolve) => { resolveNew1 = resolve; }))
      .mockReturnValueOnce(new Promise((resolve) => { resolveNew2 = resolve; }));

    const oldRun = useNotificationStore.getState().hydrate("client-1");
    useNotificationStore.getState().clearClient("client-1");
    const newRun1 = useNotificationStore.getState().hydrate("client-1");
    const newRun2 = useNotificationStore.getState().hydrate("client-1");

    // Old runner settles while newRun1 is active and newRun2 is queued.
    resolveOld({ rooms: [], spaces: [] });
    await oldRun;

    resolveNew1({ rooms: [], spaces: [] });
    await vi.waitFor(() => {
      expect(mocks.getNotificationState).toHaveBeenCalledTimes(3);
    });

    resolveNew2({ rooms: [], spaces: [] });
    await Promise.all([newRun1, newRun2]);
    expect(mocks.getNotificationState).toHaveBeenCalledTimes(3);
  });

  it("seeds railSpaceIds on equal badgeRevision and guards setRoomNotificationSetting cleanup across workspace reset", async () => {
    const store = useNotificationStore.getState();
    const rootKey = spaceUnreadKey("client-1", "!eng:example.org");

    store.syncState({
      rooms: [],
      spaces: [
        {
          client_id: "client-1",
          space_id: "!eng:example.org",
          unread_count: 3,
          notification_count: 3,
          highlight_count: 1,
          joined_room_count: 2,
          notification_mode: "AllMessages",
          all_default: true,
        },
      ],
    });

    // Badges-only update establishes (gen=1, rev=5) without railSpaceIds.
    store.applySpaceRailNotifications(
      "client-1",
      1,
      5,
      { "!eng:example.org": { mode: "MentionsOnly", joined_room_count: 2, all_default: false } },
      {},
    );
    expect(useNotificationStore.getState().spaceNotifications[rootKey]?.unread_count).toBe(3);

    // Structure-only update arrives at the same (gen=1, rev=5) with railSpaceIds.
    store.applySpaceRailNotifications(
      "client-1",
      1,
      5,
      { "!eng:example.org": { mode: "MentionsOnly", joined_room_count: 2, all_default: false } },
      {},
      new Set(["!eng:example.org"]),
    );

    // Next revision now knows !eng is a rail space and zeroes omitted counts.
    store.applySpaceRailNotifications(
      "client-1",
      1,
      6,
      { "!eng:example.org": { mode: "MentionsOnly", joined_room_count: 2, all_default: false } },
      {},
    );
    expect(useNotificationStore.getState().spaceNotifications[rootKey]?.unread_count).toBe(0);

    // Stale setRoomNotificationSetting settling after reset() must not clear a new generation's pending key.
    let resolveOld!: () => void;
    let resolveNew!: () => void;
    mocks.setRoomNotificationSetting
      .mockReturnValueOnce(new Promise<void>((resolve) => { resolveOld = resolve; }))
      .mockReturnValueOnce(new Promise<void>((resolve) => { resolveNew = resolve; }));

    const roomKey = roomUnreadKey("client-1", "!room:example.org");
    const oldCall = useNotificationStore
      .getState()
      .setRoomNotificationSetting("client-1", "!room:example.org", "DontNotify");
    useNotificationStore.getState().reset();
    const newCall = useNotificationStore
      .getState()
      .setRoomNotificationSetting("client-1", "!room:example.org", "Notify");

    expect(useNotificationStore.getState().pendingRoomNotifications[roomKey]).toBe(true);
    resolveOld();
    await oldCall;
    expect(useNotificationStore.getState().pendingRoomNotifications[roomKey]).toBe(true);

    resolveNew();
    await newCall;
    expect(useNotificationStore.getState().pendingRoomNotifications[roomKey]).toBeUndefined();
  });
});
