// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RoomType, type RoomAccessPreview, type RoomSummary } from "@/core/types";
import { useClientStore } from "@/stores/client-store";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";
import { invalidateWorkspace } from "@/stores/workspace-generation";
import { launchRoom } from "@/test/launch-fixtures";
import { RoomReplacementActionControl } from "../components/room-replacement-action";
import {
  useRoomReplacementAction,
  useRoomReplacementState,
  type RoomReplacementState,
} from "./use-room-replacement-action";

const mocks = vi.hoisted(() => ({
  previewRoomByAddress: vi.fn(),
  knockRoomByAddress: vi.fn(),
  cancelKnockRequest: vi.fn(),
  joinRoomByAddress: vi.fn(),
  getRoom: vi.fn(),
  openConversation: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("@/core/bridge/rooms", async (original) => ({
  ...(await original<typeof import("@/core/bridge/rooms")>()),
  previewRoomByAddress: mocks.previewRoomByAddress,
  knockRoomByAddress: mocks.knockRoomByAddress,
  cancelKnockRequest: mocks.cancelKnockRequest,
  joinRoomByAddress: mocks.joinRoomByAddress,
  getRoom: mocks.getRoom,
}));

vi.mock("@/features/navigation", async (original) => ({
  ...(await original<typeof import("@/features/navigation")>()),
  openConversation: mocks.openConversation,
}));

vi.mock("sonner", () => ({
  toast: {
    error: mocks.toastError,
  },
}));

function makePreview(overrides: Partial<RoomAccessPreview> = {}): RoomAccessPreview {
  return {
    client_id: "alice@example.org",
    room_id: "!new:example.org",
    address: "!new:example.org",
    display_name: "Replacement room",
    avatar_url: null,
    topic: null,
    room_type: RoomType.Default,
    is_direct: false,
    member_count: 4,
    membership: "Unknown",
    join_rule: "Knock",
    join_rule_raw: "knock",
    allowed_room_ids: [],
    can_join_restricted: false,
    ...overrides,
  };
}

describe("useRoomReplacementAction race and account isolation", () => {
  let root: Root;
  let container: HTMLDivElement;
  let fetchRoomsSpy: ReturnType<typeof vi.fn<(clientId?: string | null) => Promise<void>>>;
  let fetchSpacesSpy: ReturnType<typeof vi.fn<(clientId?: string | null) => Promise<void>>>;
  let latestState: RoomReplacementState | null;

  function Harness({
    clientId,
    successorRoomId,
    successorRoom,
  }: {
    clientId: string;
    successorRoomId: string | null;
    successorRoom: RoomSummary | null;
  }) {
    const action = useRoomReplacementAction({ clientId, successorRoomId, successorRoom });
    return action ? <RoomReplacementActionControl action={action} size="sm" /> : null;
  }

  async function renderState(
    clientId: string,
    successorRoomId: string | null,
    successorRoom: RoomSummary | null = null,
  ) {
    await act(async () =>
      root.render(
        <Harness
          clientId={clientId}
          successorRoomId={successorRoomId}
          successorRoom={successorRoom}
        />,
      ),
    );
  }

  beforeEach(() => {
    vi.clearAllMocks();
    latestState = null;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    fetchRoomsSpy = vi.fn<(clientId?: string | null) => Promise<void>>(async () => {});
    fetchSpacesSpy = vi.fn<(clientId?: string | null) => Promise<void>>(async () => {});
    useClientStore.setState({
      activeClientId: "alice@example.org",
      clientIds: ["alice@example.org", "bob@example.org"],
    });
    useRoomStore.setState({
      rooms: [],
      activeRoomId: "!old:example.org",
      fetchRooms: fetchRoomsSpy,
    });
    useSpaceStore.setState({
      spaces: [],
      fetchSpaces: fetchSpacesSpy,
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it("exposes preview loading, error, and retryPreview transitions", async () => {
    let rejectFirst!: (error: Error) => void;
    let resolveSecond!: (preview: RoomAccessPreview) => void;
    mocks.previewRoomByAddress
      .mockImplementationOnce(() => new Promise<RoomAccessPreview>((_, reject) => {
        rejectFirst = reject;
      }))
      .mockImplementationOnce(() => new Promise<RoomAccessPreview>((resolve) => {
        resolveSecond = resolve;
      }));

    await act(async () => {
      root.render(
        <StateOnlyHarness
          clientId="alice@example.org"
          successorRoomId="!new:example.org"
          successorRoom={null}
          onState={(state) => { latestState = state; }}
        />,
      );
    });
    expect(latestState?.previewStatus).toBe("loading");
    expect(latestState?.action).toBeUndefined();

    await act(async () => {
      rejectFirst(new Error("Network error"));
    });
    expect(latestState?.previewStatus).toBe("error");
    expect(latestState?.action).toBeUndefined();

    await act(async () => {
      latestState?.retryPreview();
    });
    expect(latestState?.previewStatus).toBe("loading");

    await act(async () => {
      resolveSecond(makePreview({ join_rule: "Public", join_rule_raw: "public" }));
    });
    expect(latestState?.previewStatus).toBe("ready");
    expect(latestState?.action?.kind).toBe("join");
  });

  it("applies post-knock state after switching away and returning while knock is in flight", async () => {
    mocks.previewRoomByAddress
      .mockResolvedValueOnce(makePreview({ join_rule: "Knock", membership: "Unknown" }))
      .mockResolvedValueOnce(makePreview({ join_rule: "Knock", membership: "Knocked" }));

    let resolveKnock!: (roomId: string) => void;
    mocks.knockRoomByAddress.mockImplementationOnce(
      () => new Promise<string>((resolve) => { resolveKnock = resolve; }),
    );

    await renderState("alice@example.org", "!new:example.org");
    expect(container.querySelector("button")?.textContent).toBe("Request access");

    await act(async () => container.querySelector("button")!.click());
    expect(container.querySelector("button")?.disabled).toBe(true);

    await renderState("alice@example.org", null);
    await renderState("alice@example.org", "!new:example.org");
    expect(container.querySelector("button")?.disabled).toBe(true);

    await act(async () => {
      resolveKnock("!new:example.org");
    });

    expect(container.textContent).toContain("Request pending");
    expect(container.querySelector("button")?.textContent).toBe("Cancel request");
    expect(container.querySelector("button")?.disabled).toBe(false);
  });

  it("applies post-cancel state after switching away and returning while cancel is in flight", async () => {
    mocks.previewRoomByAddress
      .mockResolvedValueOnce(makePreview({ join_rule: "Knock", membership: "Knocked" }))
      .mockResolvedValueOnce(makePreview({ join_rule: "Knock", membership: "Left" }));

    let resolveCancel!: () => void;
    mocks.cancelKnockRequest.mockImplementationOnce(
      () => new Promise<void>((resolve) => { resolveCancel = resolve; }),
    );

    await renderState("alice@example.org", "!new:example.org");
    expect(container.querySelector("button")?.textContent).toBe("Cancel request");

    await act(async () => container.querySelector("button")!.click());
    await renderState("alice@example.org", null);
    await renderState("alice@example.org", "!new:example.org");
    expect(container.querySelector("button")?.disabled).toBe(true);

    await act(async () => {
      resolveCancel();
    });

    expect(container.textContent).not.toContain("Request pending");
    expect(container.querySelector("button")?.textContent).toBe("Request access");
    expect(container.querySelector("button")?.disabled).toBe(false);
  });

  it("does not pollute the newly active account stores when switching accounts mid-join", async () => {
    mocks.previewRoomByAddress.mockResolvedValueOnce(
      makePreview({ join_rule: "Public", join_rule_raw: "public", membership: "Unknown" }),
    );

    let resolveJoin!: (roomId: string) => void;
    mocks.joinRoomByAddress.mockImplementationOnce(
      () => new Promise<string>((resolve) => { resolveJoin = resolve; }),
    );
    mocks.getRoom.mockResolvedValueOnce(
      launchRoom({
        client_id: "alice@example.org",
        room_id: "!new:example.org",
        membership: "Joined",
      }),
    );

    await renderState("alice@example.org", "!new:example.org");
    await act(async () => container.querySelector("button")!.click());

    const bobRoom = launchRoom({
      client_id: "bob@example.org",
      room_id: "!bob-room:example.org",
      membership: "Joined",
    });
    await act(async () => {
      invalidateWorkspace();
      useClientStore.setState({ activeClientId: "bob@example.org" });
      useRoomStore.setState({ rooms: [bobRoom], activeRoomId: bobRoom.room_id });
      root.render(
        <Harness clientId="bob@example.org" successorRoomId={null} successorRoom={null} />,
      );
    });

    await act(async () => {
      resolveJoin("!new:example.org");
    });

    expect(fetchRoomsSpy).not.toHaveBeenCalled();
    expect(fetchSpacesSpy).not.toHaveBeenCalled();
    expect(mocks.getRoom).not.toHaveBeenCalled();
    expect(mocks.openConversation).not.toHaveBeenCalled();
    expect(useRoomStore.getState().rooms.map((r) => `${r.client_id}:${r.room_id}`)).toEqual([
      "bob@example.org:!bob-room:example.org",
    ]);
  });

  it("clears stale Knocked preview when local membership becomes Invited and is later revoked", async () => {
    let resolveRevokedPreview!: (preview: RoomAccessPreview) => void;
    mocks.previewRoomByAddress
      .mockResolvedValueOnce(makePreview({ join_rule: "Knock", membership: "Knocked" }))
      .mockImplementationOnce(
        () => new Promise<RoomAccessPreview>((resolve) => { resolveRevokedPreview = resolve; }),
      );

    await renderState("alice@example.org", "!new:example.org");
    expect(container.querySelector("button")?.textContent).toBe("Cancel request");

    const invited = launchRoom({
      client_id: "alice@example.org",
      room_id: "!new:example.org",
      membership: "Invited",
    });
    await renderState("alice@example.org", "!new:example.org", invited);
    expect(container.querySelector("button")?.textContent).toBe("Open replacement");

    await renderState("alice@example.org", "!new:example.org", null);
    expect(container.querySelector("button")).toBeNull();

    await act(async () => {
      resolveRevokedPreview(makePreview({ join_rule: "Knock", membership: "Left" }));
    });
    expect(container.querySelector("button")?.textContent).toBe("Request access");
  });

  it("restores the prior button on knock failure after switching across another upgraded room without redundant preview", async () => {
    mocks.previewRoomByAddress
      .mockResolvedValueOnce(makePreview({ room_id: "!newA:example.org", join_rule: "Knock" }))
      .mockResolvedValueOnce(makePreview({ room_id: "!newB:example.org", join_rule: "Public" }));

    let rejectKnock!: (error: Error) => void;
    mocks.knockRoomByAddress.mockImplementationOnce(
      () => new Promise<string>((_, reject) => { rejectKnock = reject; }),
    );

    await renderState("alice@example.org", "!newA:example.org");
    await act(async () => container.querySelector("button")!.click());

    await renderState("alice@example.org", "!newB:example.org");
    await renderState("alice@example.org", "!newA:example.org");
    expect(mocks.previewRoomByAddress).toHaveBeenCalledTimes(2);
    expect(container.querySelector("button")?.disabled).toBe(true);

    await act(async () => {
      rejectKnock(new Error("Knock failed"));
    });
    expect(mocks.toastError).toHaveBeenCalledWith("Knock failed");
    expect(container.querySelector("button")?.textContent).toBe("Request access");
    expect(container.querySelector("button")?.disabled).toBe(false);
  });

  it("isolates in-flight knock across A -> B -> A account switches", async () => {
    mocks.previewRoomByAddress
      .mockResolvedValueOnce(makePreview({ join_rule: "Knock", membership: "Unknown" }))
      .mockResolvedValueOnce(makePreview({ join_rule: "Knock", membership: "Unknown" }));

    let resolveOldKnock!: (roomId: string) => void;
    mocks.knockRoomByAddress.mockImplementationOnce(
      () => new Promise<string>((resolve) => { resolveOldKnock = resolve; }),
    );

    await renderState("alice@example.org", "!new:example.org");
    await act(async () => container.querySelector("button")!.click());

    await act(async () => {
      invalidateWorkspace();
      useClientStore.setState({ activeClientId: "bob@example.org" });
      root.render(
        <Harness clientId="bob@example.org" successorRoomId={null} successorRoom={null} />,
      );
    });
    await act(async () => {
      invalidateWorkspace();
      useClientStore.setState({ activeClientId: "alice@example.org" });
      root.render(
        <Harness
          clientId="alice@example.org"
          successorRoomId="!new:example.org"
          successorRoom={null}
        />,
      );
    });

    await act(async () => {
      resolveOldKnock("!new:example.org");
    });

    expect(fetchRoomsSpy).not.toHaveBeenCalled();
    expect(container.querySelector("button")?.textContent).toBe("Request access");
    expect(container.querySelector("button")?.disabled).toBe(false);
  });
});

function StateOnlyHarness({
  clientId,
  successorRoomId,
  successorRoom,
  onState,
}: {
  clientId: string;
  successorRoomId: string | null;
  successorRoom: RoomSummary | null;
  onState: (state: RoomReplacementState) => void;
}) {
  const state = useRoomReplacementState({ clientId, successorRoomId, successorRoom });
  onState(state);
  return state.action ? <RoomReplacementActionControl action={state.action} size="sm" /> : null;
}
