import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CoreCommandError } from "@/core/bridge/common";
import {
  RoomType,
  type RoomAccessPreview,
  type RoomSummary,
  type SpaceSummary,
} from "@/core/types";

const mocks = vi.hoisted(() => ({
  acceptInvite: vi.fn(),
  cancelRoomJoin: vi.fn(),
  getRoom: vi.fn(),
  getRooms: vi.fn(),
  getSpaceRoomFilters: vi.fn(),
  getSpaces: vi.fn(),
  joinRoomByAddress: vi.fn(),
  knockRoomByAddress: vi.fn(),
}));

vi.mock("@/core/bridge/rooms", () => ({
  acceptInvite: mocks.acceptInvite,
  cancelRoomJoin: mocks.cancelRoomJoin,
  getRoom: mocks.getRoom,
  getRooms: mocks.getRooms,
  joinRoomByAddress: mocks.joinRoomByAddress,
  knockRoomByAddress: mocks.knockRoomByAddress,
}));

vi.mock("@/core/bridge/spaces", () => ({
  getSpaceRoomFilters: mocks.getSpaceRoomFilters,
  getSpaces: mocks.getSpaces,
}));

vi.mock("@/core/platform/local-drafts", () => ({
  localDraftApi: () => ({
    read: async () => ({ epoch: "test", draft: null }),
    write: async () => undefined,
    list: async () => [],
    recover: async () => undefined,
    clearAccount: async () => undefined,
  }),
}));

import { handleRoomJoinProgressEvent } from "@/core/events/handlers/room-join-progress";
import { changeDraft, useDraftStore } from "@/features/timeline";
import { useClientStore } from "@/stores/client-store";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";
import { useJoinOperationStore } from "./join-operation-store";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeRoom(overrides: Partial<RoomSummary> = {}): RoomSummary {
  return {
    client_id: "@me:matrix.org",
    room_id: "!joined:example.org",
    display_name: "Joined Room",
    avatar_url: null,
    topic: null,
    permalink: null,
    room_version: "10",
    upgrade: { predecessor_room_id: null, successor_room_id: null, successor_reason: null },
    room_type: RoomType.Default,
    membership: "Joined",
    is_encrypted: false,
    is_direct: false,
    invite_sender_id: null,
    can_invite: true,
    unread_count: 0,
    highlight_count: 0,
    last_event_timestamp: null,
    last_event_preview: null,
    push_rule: "Notify",
    member_count: 5,
    ...overrides,
  };
}

function makeSpace(overrides: Partial<SpaceSummary> = {}): SpaceSummary {
  return {
    client_id: "@me:matrix.org",
    space_id: "!space:example.org",
    display_name: "Joined Space",
    order: null,
    avatar_url: null,
    banner_url: null,
    topic: null,
    permalink: null,
    room_version: "10",
    upgrade: { predecessor_room_id: null, successor_room_id: null, successor_reason: null },
    membership: "Joined",
    ...overrides,
  };
}

function makePreview(overrides: Partial<RoomAccessPreview> = {}): RoomAccessPreview {
  return {
    client_id: "@me:matrix.org",
    room_id: "!joined:example.org",
    address: "#joined:example.org",
    display_name: "Joined Room",
    avatar_url: null,
    topic: null,
    room_type: RoomType.Default,
    is_direct: false,
    member_count: 5,
    membership: "Left",
    join_rule: "Public",
    join_rule_raw: "public",
    allowed_room_ids: [],
    can_join_restricted: false,
    ...overrides,
  };
}

beforeEach(() => {
  useJoinOperationStore.getState().reset();
  useClientStore.setState({ activeClientId: "@me:matrix.org" });
  useRoomStore.setState({ rooms: [], activeRoomId: "!origin:matrix.org" });
  useSpaceStore.setState({
    spaces: [],
    roomFilters: [],
    activeSpaceId: null,
    activeSpacePath: [],
    activeMetaSpace: null,
  });
  useDraftStore.setState({ entries: {}, roomIds: {}, submissions: {} });

  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.cancelRoomJoin.mockResolvedValue(undefined);
  mocks.getRoom.mockResolvedValue(null);
  mocks.getRooms.mockResolvedValue([]);
  mocks.getSpaces.mockResolvedValue([]);
  mocks.getSpaceRoomFilters.mockResolvedValue([]);
});

afterEach(() => {
  useJoinOperationStore.getState().reset();
  vi.useRealTimers();
});

describe("useJoinOperationStore & RoomJoinProgress lifecycle", () => {
  it("tracks RoomJoinProgress phase transitions and auto-navigates cleanly when origin is unchanged and draft is empty", async () => {
    const joinDeferred = deferred<string>();
    const joinedRoom = makeRoom();
    mocks.joinRoomByAddress.mockReturnValueOnce(joinDeferred.promise);
    mocks.getRoom.mockResolvedValueOnce(joinedRoom);

    const opId = useJoinOperationStore.getState().startJoin({
      clientId: "@me:matrix.org",
      address: "#joined:example.org",
      preview: makePreview(),
    });

    expect(mocks.joinRoomByAddress).toHaveBeenCalledWith(
      "#joined:example.org",
      "@me:matrix.org",
      opId,
    );
    expect(useJoinOperationStore.getState().jobs[0]?.phase).toBe("resolving_address");

    // Apply live backend RoomJoinProgress events via the dedicated event handler
    expect(handleRoomJoinProgressEvent(
      {
        domain: "RoomJoinProgress",
        payload: {
          progress: {
            clientId: "@me:matrix.org",
            operationId: opId,
            phase: "joining_server",
            roomId: "!joined:example.org",
            serverName: "federated.example",
          },
        },
      },
      { applyProgress: useJoinOperationStore.getState().applyProgress },
    )).toBe(true);

    expect(useJoinOperationStore.getState().jobs[0]).toMatchObject({
      phase: "joining_server",
      serverName: "federated.example",
      roomId: "!joined:example.org",
    });

    joinDeferred.resolve("!joined:example.org");

    await vi.waitFor(() => {
      expect(useRoomStore.getState().activeRoomId).toBe("!joined:example.org");
    });

    // Job is cleared cleanly on auto-navigation; targeted getRoom used instead of full fetchRooms
    expect(useJoinOperationStore.getState().jobs).toHaveLength(0);
    expect(mocks.getRoom).toHaveBeenCalledWith("@me:matrix.org", "!joined:example.org");
    expect(mocks.getRooms).not.toHaveBeenCalled();
  });

  it("cancels an in-flight join, ignores RoomJoinCancelled and late progress, and prevents late navigation", async () => {
    const joinDeferred = deferred<string>();
    mocks.joinRoomByAddress.mockReturnValueOnce(joinDeferred.promise);

    const opId = useJoinOperationStore.getState().startJoin({
      clientId: "@me:matrix.org",
      address: "#slow:example.org",
    });
    expect(useJoinOperationStore.getState().jobs).toHaveLength(1);

    await useJoinOperationStore.getState().cancelJoin(opId);
    expect(mocks.cancelRoomJoin).toHaveBeenCalledWith(opId);
    expect(useJoinOperationStore.getState().jobs).toHaveLength(0);

    // Late progress event is ignored
    useJoinOperationStore.getState().applyProgress({
      clientId: "@me:matrix.org",
      operationId: opId,
      phase: "syncing_room",
      roomId: "!slow:example.org",
      serverName: "example.org",
    });
    expect(useJoinOperationStore.getState().jobs).toHaveLength(0);

    // Backend rejects with RoomJoinCancelled — silently ignored, no error job
    joinDeferred.reject(new CoreCommandError({
      kind: "Other",
      code: "RoomJoinCancelled",
      matrixErrorCode: null,
      httpStatusCode: null,
      message: "Join cancelled.",
    }));
    await Promise.resolve();
    await Promise.resolve();

    expect(useJoinOperationStore.getState().jobs).toHaveLength(0);
    expect(useRoomStore.getState().activeRoomId).toBe("!origin:matrix.org");
  });

  it("enforces the non-hijack rule when the user switches rooms, starts typing a draft, or switches accounts", async () => {
    vi.useFakeTimers();

    // Case 1: user switched rooms while join was in flight
    const join1 = deferred<string>();
    mocks.joinRoomByAddress.mockReturnValueOnce(join1.promise);
    mocks.getRoom.mockResolvedValueOnce(makeRoom({ room_id: "!r1:example.org", display_name: "Room One" }));

    const op1 = useJoinOperationStore.getState().startJoin({
      clientId: "@me:matrix.org",
      address: "#r1:example.org",
    });
    useRoomStore.setState({ activeRoomId: "!other:matrix.org" });
    join1.resolve("!r1:example.org");

    await vi.waitFor(() => {
      expect(useJoinOperationStore.getState().jobs[0]?.status).toBe("succeeded");
    });
    expect(useRoomStore.getState().activeRoomId).toBe("!other:matrix.org");

    // Clicking Open navigates immediately and removes the banner
    useJoinOperationStore.getState().openJoinedTarget(op1);
    expect(useRoomStore.getState().activeRoomId).toBe("!r1:example.org");
    expect(useJoinOperationStore.getState().jobs).toHaveLength(0);

    // Case 2: user stayed in origin room but started typing a draft
    useRoomStore.setState({ activeRoomId: "!origin:matrix.org" });
    const join2 = deferred<string>();
    mocks.joinRoomByAddress.mockReturnValueOnce(join2.promise);
    mocks.getRoom.mockResolvedValueOnce(makeRoom({ room_id: "!r2:example.org", display_name: "Room Two" }));

    useJoinOperationStore.getState().startJoin({
      clientId: "@me:matrix.org",
      address: "#r2:example.org",
    });
    changeDraft("@me:matrix.org", "!origin:matrix.org", { text: "typing something important" });
    join2.resolve("!r2:example.org");

    await vi.waitFor(() => {
      expect(useJoinOperationStore.getState().jobs[0]?.status).toBe("succeeded");
    });
    expect(useRoomStore.getState().activeRoomId).toBe("!origin:matrix.org");

    // Auto-dismisses after 10s
    await vi.advanceTimersByTimeAsync(10_000);
    expect(useJoinOperationStore.getState().jobs).toHaveLength(0);

    // Case 3: user switched accounts while join was in flight
    useDraftStore.setState({ entries: {}, roomIds: {}, submissions: {} });
    const join3 = deferred<string>();
    mocks.joinRoomByAddress.mockReturnValueOnce(join3.promise);
    mocks.getRoom.mockResolvedValueOnce(makeRoom({ room_id: "!r3:example.org", display_name: "Room Three" }));

    useJoinOperationStore.getState().startJoin({
      clientId: "@me:matrix.org",
      address: "#r3:example.org",
    });
    useClientStore.setState({ activeClientId: "@other:matrix.org" });
    join3.resolve("!r3:example.org");

    await vi.waitFor(() => {
      expect(useJoinOperationStore.getState().jobs[0]?.status).toBe("succeeded");
    });
    expect(useRoomStore.getState().activeRoomId).toBe("!origin:matrix.org");
  });

  it("handles knock confirmation with 5s auto-dismiss and no navigation", async () => {
    vi.useFakeTimers();
    mocks.knockRoomByAddress.mockResolvedValueOnce("!knocked:example.org");

    useJoinOperationStore.getState().startKnock({
      clientId: "@me:matrix.org",
      address: "#guild:example.org",
      preview: makePreview({ display_name: "Guild", join_rule: "Knock" }),
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(useJoinOperationStore.getState().jobs[0]?.status).toBe("succeeded");
    expect(useRoomStore.getState().activeRoomId).toBe("!origin:matrix.org");

    await vi.advanceTimersByTimeAsync(4_999);
    expect(useJoinOperationStore.getState().jobs).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(useJoinOperationStore.getState().jobs).toHaveLength(0);
  });

  it("handles acceptInvite and transitions to error + retry cleanly on failure", async () => {
    mocks.acceptInvite.mockRejectedValueOnce(new CoreCommandError({
      kind: "Network",
      code: null,
      matrixErrorCode: null,
      httpStatusCode: null,
      message: "Offline",
    }));

    const failedOp = useJoinOperationStore.getState().startAcceptInvite({
      clientId: "@me:matrix.org",
      address: "#invite:example.org",
      preview: makePreview({
        room_id: "!space:example.org",
        display_name: "Joined Space",
        membership: "Invited",
        room_type: RoomType.Space,
      }),
    });

    await vi.waitFor(() => {
      expect(useJoinOperationStore.getState().jobs[0]?.status).toBe("error");
    });
    expect(useJoinOperationStore.getState().jobs[0]?.errorMessage).toContain("Couldn't reach example.org to join.");

    mocks.acceptInvite.mockResolvedValueOnce(undefined);
    mocks.getSpaces.mockResolvedValueOnce([makeSpace()]);
    useJoinOperationStore.getState().retryJoin(failedOp);

    await vi.waitFor(() => {
      expect(useSpaceStore.getState().activeSpaceId).toBe("!space:example.org");
    });
    expect(useRoomStore.getState().activeRoomId).toBeNull();
    expect(useJoinOperationStore.getState().jobs).toHaveLength(0);
  });

  it("does not mutate the active account's room or space stores when a background join completes after switching accounts", async () => {
    const accountBSpace = makeSpace({
      client_id: "@bob:b.org",
      space_id: "!bob-space:b.org",
      display_name: "Bob Space",
    });
    const accountBRoom = makeRoom({
      client_id: "@bob:b.org",
      room_id: "!bob-room:b.org",
      display_name: "Bob Room",
    });

    const spaceJoin = deferred<string>();
    mocks.joinRoomByAddress.mockReturnValueOnce(spaceJoin.promise);
    mocks.getRoom.mockResolvedValueOnce(null);

    const spaceOp = useJoinOperationStore.getState().startJoin({
      clientId: "@me:matrix.org",
      address: "#alice-space:matrix.org",
      preview: makePreview({
        room_id: "!alice-space:matrix.org",
        display_name: "Alice Space",
        room_type: RoomType.Space,
      }),
    });

    // Switch to Account B before Account A's space join completes
    useClientStore.setState({ activeClientId: "@bob:b.org" });
    useSpaceStore.setState({ spaces: [accountBSpace], activeSpaceId: "!bob-space:b.org", roomFilters: [] });
    useRoomStore.setState({ rooms: [accountBRoom], activeRoomId: "!bob-room:b.org" });

    spaceJoin.resolve("!alice-space:matrix.org");

    await vi.waitFor(() => {
      expect(useJoinOperationStore.getState().jobs.find((j) => j.operationId === spaceOp)?.status).toBe("succeeded");
    });
    expect(mocks.getSpaces).not.toHaveBeenCalled();
    expect(useSpaceStore.getState().spaces.map((s) => s.client_id)).toEqual(["@bob:b.org"]);
    expect(useSpaceStore.getState().activeSpaceId).toBe("!bob-space:b.org");

    // Also verify room join does not pollute Account B's room store
    const roomJoin = deferred<string>();
    mocks.joinRoomByAddress.mockReturnValueOnce(roomJoin.promise);
    mocks.getRoom.mockResolvedValueOnce(makeRoom({
      client_id: "@me:matrix.org",
      room_id: "!alice-room:matrix.org",
      display_name: "Alice Room",
    }));

    const roomOp = useJoinOperationStore.getState().startJoin({
      clientId: "@me:matrix.org",
      address: "#alice-room:matrix.org",
    });
    roomJoin.resolve("!alice-room:matrix.org");

    await vi.waitFor(() => {
      expect(useJoinOperationStore.getState().jobs.find((j) => j.operationId === roomOp)?.status).toBe("succeeded");
    });
    expect(useRoomStore.getState().rooms.map((r) => r.client_id)).toEqual(["@bob:b.org"]);
  });

  it("preserves knock reason on retryJoin and cancels backend join on clearClient", async () => {
    mocks.knockRoomByAddress.mockRejectedValueOnce(new CoreCommandError({
      kind: "Network",
      code: null,
      matrixErrorCode: null,
      httpStatusCode: null,
      message: "Offline",
    }));

    const knockOp = useJoinOperationStore.getState().startKnock({
      clientId: "@me:matrix.org",
      address: "#guild:example.org",
      reason: "Please let me in",
    });

    await vi.waitFor(() => {
      expect(useJoinOperationStore.getState().jobs[0]?.status).toBe("error");
    });

    mocks.knockRoomByAddress.mockResolvedValueOnce("!guild:example.org");
    useJoinOperationStore.getState().retryJoin(knockOp);
    await vi.waitFor(() => {
      expect(mocks.knockRoomByAddress).toHaveBeenLastCalledWith(
        "#guild:example.org",
        "@me:matrix.org",
        "Please let me in",
      );
    });

    const runningJoin = deferred<string>();
    mocks.joinRoomByAddress.mockReturnValueOnce(runningJoin.promise);
    const activeOp = useJoinOperationStore.getState().startJoin({
      clientId: "@me:matrix.org",
      address: "#slow:example.org",
    });
    useJoinOperationStore.getState().clearClient("@me:matrix.org");
    expect(mocks.cancelRoomJoin).toHaveBeenCalledWith(activeOp);
  });
});
