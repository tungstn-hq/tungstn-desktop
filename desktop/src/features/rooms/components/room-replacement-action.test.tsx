// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RoomType, type RoomAccessPreview, type RoomSummary } from "@/core/types";
import { useClientStore } from "@/stores/client-store";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";
import { launchRoom } from "@/test/launch-fixtures";
import {
  RoomReplacementActionControl,
  reconcilePreviewAfterCancelKnock,
  reconcilePreviewAfterKnock,
  resolveRoomReplacementActionKind,
  type RoomReplacementAction,
} from "./room-replacement-action";
import { useRoomReplacementAction } from "../hooks/use-room-replacement-action";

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

describe("resolveRoomReplacementActionKind", () => {
  it("prioritizes local membership when present", () => {
    expect(resolveRoomReplacementActionKind({ membership: "Joined" }, null)).toBe("open");
    expect(resolveRoomReplacementActionKind({ membership: "Invited" }, null)).toBe("open");
    expect(resolveRoomReplacementActionKind({ membership: "Knocked" }, null)).toBe("cancel_knock");
    expect(
      resolveRoomReplacementActionKind({ membership: "Banned" }, makePreview({ join_rule: "Public" })),
    ).toBeNull();
  });

  it("maps unjoined replacement join rules accurately", () => {
    expect(resolveRoomReplacementActionKind(null, null)).toBeNull();
    expect(resolveRoomReplacementActionKind(null, makePreview({ membership: "Joined" }))).toBe("open");
    expect(resolveRoomReplacementActionKind(null, makePreview({ membership: "Invited" }))).toBe("open");
    expect(resolveRoomReplacementActionKind(null, makePreview({ membership: "Knocked" }))).toBe("cancel_knock");
    expect(resolveRoomReplacementActionKind(null, makePreview({ membership: "Banned", join_rule: "Public" }))).toBeNull();

    expect(resolveRoomReplacementActionKind(null, makePreview({ join_rule: "Knock" }))).toBe("knock");
    expect(
      resolveRoomReplacementActionKind(
        null,
        makePreview({ join_rule: "KnockRestricted", can_join_restricted: false }),
      ),
    ).toBe("knock");
    expect(
      resolveRoomReplacementActionKind(
        null,
        makePreview({ join_rule: "KnockRestricted", can_join_restricted: true }),
      ),
    ).toBe("join");
    expect(resolveRoomReplacementActionKind(null, makePreview({ join_rule: "Public" }))).toBe("join");
    expect(
      resolveRoomReplacementActionKind(
        null,
        makePreview({ join_rule: "Restricted", can_join_restricted: true }),
      ),
    ).toBe("join");
    expect(
      resolveRoomReplacementActionKind(
        null,
        makePreview({ join_rule: "Restricted", can_join_restricted: false }),
      ),
    ).toBeNull();
    expect(resolveRoomReplacementActionKind(null, makePreview({ join_rule: "Invite" }))).toBeNull();
    expect(resolveRoomReplacementActionKind(null, makePreview({ join_rule: "Private" }))).toBeNull();
    expect(resolveRoomReplacementActionKind(null, makePreview({ join_rule: "Custom" }))).toBeNull();
    expect(resolveRoomReplacementActionKind(null, makePreview({ join_rule: "Unknown" }))).toBeNull();
  });
});

describe("preview reconciliation helpers", () => {
  it("preserves prior join rules and handles already-accepted knocks", () => {
    const previous = makePreview({ join_rule: "Knock", membership: "Left" });
    const unknownRefresh = makePreview({ join_rule: "Unknown", join_rule_raw: null, membership: "Unknown" });
    expect(
      reconcilePreviewAfterKnock(previous, unknownRefresh, "alice@example.org", "!new:example.org"),
    ).toMatchObject({ membership: "Knocked", join_rule: "Knock" });

    const acceptedRefresh = makePreview({ membership: "Invited", join_rule: "Knock" });
    expect(
      reconcilePreviewAfterKnock(previous, acceptedRefresh, "alice@example.org", "!new:example.org"),
    ).toEqual(acceptedRefresh);
  });

  it("normalizes stale Knocked membership after cancellation while keeping known join rules", () => {
    const previous = makePreview({ join_rule: "Knock", membership: "Knocked" });
    const staleRefresh = makePreview({ join_rule: "Unknown", join_rule_raw: null, membership: "Knocked" });
    expect(reconcilePreviewAfterCancelKnock(previous, staleRefresh)).toMatchObject({
      membership: "Left",
      join_rule: "Knock",
    });

    const inviteNow = makePreview({ join_rule: "Invite", membership: "Left" });
    expect(reconcilePreviewAfterCancelKnock(previous, inviteNow)).toEqual(inviteNow);

    expect(reconcilePreviewAfterCancelKnock(previous, null)).toMatchObject({
      membership: "Left",
      join_rule: "Knock",
    });
  });
});

describe("RoomReplacementActionControl sizing and emphasis", () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it("renders primary emphasis and stacked pending status at size lg", async () => {
    const onJoin = vi.fn();
    await act(async () =>
      root.render(
        <RoomReplacementActionControl
          action={{ kind: "join", onAction: onJoin }}
          size="lg"
          emphasis="primary"
          showIcon
          className="h-11 rounded-xl"
        />,
      ),
    );

    const joinButton = container.querySelector("button")!;
    expect(joinButton.textContent).toBe("Join replacement");
    expect(joinButton.className).toContain("text-primary-foreground");
    expect(joinButton.className).toContain("rounded-xl");
    expect(joinButton.querySelector("svg")).not.toBeNull();

    const onCancel = vi.fn();
    await act(async () =>
      root.render(
        <RoomReplacementActionControl
          action={{ kind: "cancel_knock", onAction: onCancel }}
          size="lg"
          emphasis="primary"
          showIcon
        />,
      ),
    );
    expect(container.textContent).toContain("Request pending");
    const cancelButton = container.querySelector("button")!;
    expect(cancelButton.textContent).toBe("Cancel request");
    expect(cancelButton.className).toContain("border-destructive");
    expect(cancelButton.parentElement?.className).toContain("flex-col");
  });
});

describe("useRoomReplacementAction and RoomReplacementActionControl", () => {
  let root: Root;
  let container: HTMLDivElement;
  let latestAction: RoomReplacementAction | undefined;
  let fetchRoomsSpy: ReturnType<typeof vi.fn<(clientId?: string | null) => Promise<void>>>;
  let fetchSpacesSpy: ReturnType<typeof vi.fn<(clientId?: string | null) => Promise<void>>>;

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
    latestAction = action;
    return action ? <RoomReplacementActionControl action={action} size="sm" /> : null;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    latestAction = undefined;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    fetchRoomsSpy = vi.fn<(clientId?: string | null) => Promise<void>>(async () => {});
    fetchSpacesSpy = vi.fn<(clientId?: string | null) => Promise<void>>(async () => {});
    useClientStore.setState({ activeClientId: "alice@example.org", clientIds: ["alice@example.org"] });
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

  it("supports inline knock and cancel request transitions on knockable replacement rooms", async () => {
    mocks.previewRoomByAddress
      .mockResolvedValueOnce(makePreview({ join_rule: "Knock", membership: "Unknown" }))
      .mockResolvedValueOnce(makePreview({ join_rule: "Knock", membership: "Knocked" }))
      .mockResolvedValueOnce(makePreview({ join_rule: "Knock", membership: "Left" }));

    let resolveKnock!: (roomId: string) => void;
    mocks.knockRoomByAddress.mockImplementationOnce(
      () => new Promise<string>((resolve) => { resolveKnock = resolve; }),
    );
    mocks.cancelKnockRequest.mockResolvedValueOnce(undefined);

    await act(async () =>
      root.render(
        <Harness
          clientId="alice@example.org"
          successorRoomId="!new:example.org"
          successorRoom={null}
        />,
      ),
    );

    const requestButton = container.querySelector("button")!;
    expect(requestButton.textContent).toBe("Request access");

    // Click twice while in flight; only one knock IPC should run.
    await act(async () => {
      requestButton.click();
      requestButton.click();
    });
    expect(mocks.knockRoomByAddress).toHaveBeenCalledTimes(1);
    expect(mocks.knockRoomByAddress).toHaveBeenCalledWith("!new:example.org", "alice@example.org");
    expect(container.querySelector("button")?.disabled).toBe(true);

    await act(async () => {
      resolveKnock("!new:example.org");
    });

    expect(container.textContent).toContain("Request pending");
    const cancelButton = container.querySelector("button")!;
    expect(cancelButton.textContent).toBe("Cancel request");
    expect(cancelButton.disabled).toBe(false);

    // Seed a temporary Knocked room entry to verify cancellation removes stale store state too.
    useRoomStore.setState({
      rooms: [
        launchRoom({
          client_id: "alice@example.org",
          room_id: "!new:example.org",
          membership: "Knocked",
        }),
      ],
    });

    await act(async () => cancelButton.click());
    expect(mocks.cancelKnockRequest).toHaveBeenCalledWith("alice@example.org", "!new:example.org");
    expect(useRoomStore.getState().rooms.some((r) => r.room_id === "!new:example.org")).toBe(false);
    expect(container.querySelector("button")?.textContent).toBe("Request access");
  });

  it("joins a public replacement room and navigates to it", async () => {
    const joinedRoom = launchRoom({
      client_id: "alice@example.org",
      room_id: "!new:example.org",
      membership: "Joined",
    });
    mocks.previewRoomByAddress.mockResolvedValueOnce(
      makePreview({ join_rule: "Public", join_rule_raw: "public", membership: "Unknown" }),
    );
    mocks.joinRoomByAddress.mockResolvedValueOnce("!new:example.org");
    mocks.getRoom.mockResolvedValueOnce(joinedRoom);

    await act(async () =>
      root.render(
        <Harness
          clientId="alice@example.org"
          successorRoomId="!new:example.org"
          successorRoom={null}
        />,
      ),
    );

    const joinButton = container.querySelector("button")!;
    expect(joinButton.textContent).toBe("Join replacement");

    await act(async () => joinButton.click());
    expect(mocks.joinRoomByAddress).toHaveBeenCalledWith("!new:example.org", "alice@example.org");
    expect(fetchRoomsSpy).toHaveBeenCalledWith("alice@example.org");
    expect(fetchSpacesSpy).toHaveBeenCalledWith("alice@example.org");
    expect(useRoomStore.getState().rooms.some((r) => r.room_id === "!new:example.org")).toBe(true);
    expect(mocks.openConversation).toHaveBeenCalledWith(
      "alice@example.org",
      "!new:example.org",
      undefined,
      "room",
    );
  });

  it("omits action button for invite-only rooms and avoids preview when already joined", async () => {
    mocks.previewRoomByAddress.mockResolvedValueOnce(
      makePreview({ join_rule: "Invite", join_rule_raw: "invite", membership: "Unknown" }),
    );

    await act(async () =>
      root.render(
        <Harness
          clientId="alice@example.org"
          successorRoomId="!invite:example.org"
          successorRoom={null}
        />,
      ),
    );
    expect(container.querySelector("button")).toBeNull();
    expect(mocks.previewRoomByAddress).toHaveBeenCalledTimes(1);

    const joined = launchRoom({
      client_id: "alice@example.org",
      room_id: "!joined:example.org",
      membership: "Joined",
    });
    await act(async () =>
      root.render(
        <Harness
          clientId="alice@example.org"
          successorRoomId="!joined:example.org"
          successorRoom={joined}
        />,
      ),
    );
    expect(mocks.previewRoomByAddress).toHaveBeenCalledTimes(1);
    expect(container.querySelector("button")?.textContent).toBe("Open replacement");
  });

  it("reports knock errors via toast and ignores stale navigation after room switch", async () => {
    mocks.previewRoomByAddress
      .mockResolvedValueOnce(makePreview({ join_rule: "Knock", membership: "Unknown" }))
      .mockResolvedValueOnce(makePreview({ room_id: "!other:example.org", join_rule: "Public" }));
    mocks.knockRoomByAddress.mockRejectedValueOnce(new Error("Knock denied"));

    await act(async () =>
      root.render(
        <Harness
          clientId="alice@example.org"
          successorRoomId="!new:example.org"
          successorRoom={null}
        />,
      ),
    );

    await act(async () => container.querySelector("button")!.click());
    expect(mocks.toastError).toHaveBeenCalledWith("Knock denied");
    expect(latestAction?.kind).toBe("knock");

    // Switch to a joinable room, start join, then switch away before join finishes.
    let resolveJoin!: (roomId: string) => void;
    mocks.joinRoomByAddress.mockImplementationOnce(
      () => new Promise<string>((resolve) => { resolveJoin = resolve; }),
    );
    mocks.getRoom.mockResolvedValueOnce(null);

    await act(async () =>
      root.render(
        <Harness
          clientId="alice@example.org"
          successorRoomId="!other:example.org"
          successorRoom={null}
        />,
      ),
    );
    await act(async () => container.querySelector("button")!.click());

    await act(async () =>
      root.render(
        <Harness
          clientId="alice@example.org"
          successorRoomId={null}
          successorRoom={null}
        />,
      ),
    );
    await act(async () => {
      resolveJoin("!other:example.org");
    });
    expect(mocks.openConversation).not.toHaveBeenCalled();
  });
});
