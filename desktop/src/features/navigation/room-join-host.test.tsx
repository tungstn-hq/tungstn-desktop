// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CoreCommandError } from "@/core/bridge/common";
import { RoomType } from "@/core/types";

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

import { changeDraft, draftKey, useDraftStore } from "@/features/timeline";
import { useClientStore } from "@/stores/client-store";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";
import { useJoinOperationStore } from "./join-operation-store";
import { RoomJoinHost } from "./room-join-host";

describe("RoomJoinHost", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    useJoinOperationStore.getState().reset();
    useClientStore.setState({ activeClientId: "@me:matrix.org" });
    useRoomStore.setState({ rooms: [], activeRoomId: "!origin:matrix.org" });
    useSpaceStore.setState({ spaces: [], roomFilters: [], activeSpaceId: null, activeMetaSpace: null });
    useDraftStore.setState({ entries: {}, roomIds: {}, submissions: {} });
    for (const mock of Object.values(mocks)) mock.mockReset();
    mocks.cancelRoomJoin.mockResolvedValue(undefined);
    mocks.joinRoomByAddress.mockImplementation(() => new Promise(() => undefined));
  });

  afterEach(async () => {
    useJoinOperationStore.getState().reset();
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
  });

  it("renders live phase copy, elapsed timer after 3s, motion-reduce hairline, Cancel, and caps visible stack at 2 + overflow", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-23T18:00:00.000Z"));

    await act(async () => {
      root.render(createElement(RoomJoinHost));
    });
    expect(container.querySelector("[data-room-join-host]")).toBeNull();

    let op1 = "";
    await act(async () => {
      op1 = useJoinOperationStore.getState().startJoin({
        clientId: "@me:matrix.org",
        address: "#alpha:example.org",
      });
      useJoinOperationStore.getState().startJoin({
        clientId: "@me:matrix.org",
        address: "#beta:example.org",
      });
      useJoinOperationStore.getState().startJoin({
        clientId: "@me:matrix.org",
        address: "#gamma:example.org",
      });
      // Different account job is hidden from activeClientId
      useJoinOperationStore.getState().startJoin({
        clientId: "@other:matrix.org",
        address: "#other:example.org",
      });
    });

    expect(container.querySelectorAll("[data-room-join-job]")).toHaveLength(2);
    expect(container.querySelector("[data-room-join-overflow]")?.textContent).toBe("+1 more");
    expect(container.textContent).toContain("Resolving #alpha:example.org…");
    expect(container.querySelector(".composer-upload-indeterminate")?.className)
      .toContain("motion-reduce:animate-none");

    // Advance phase to joining_server and advance clock by 3s -> elapsed timer appears
    await act(async () => {
      useJoinOperationStore.getState().applyProgress({
        clientId: "@me:matrix.org",
        operationId: op1,
        phase: "joining_server",
        roomId: "!alpha:example.org",
        serverName: "example.org",
      });
    });
    expect(container.textContent).toContain("Joining #alpha:example.org via example.org…");
    expect(container.querySelector("[data-room-join-elapsed]")).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(container.querySelector("[data-room-join-elapsed]")?.textContent).toBe("3s");

    // Phase syncing_room
    await act(async () => {
      useJoinOperationStore.getState().applyProgress({
        clientId: "@me:matrix.org",
        operationId: op1,
        phase: "syncing_room",
        roomId: "!alpha:example.org",
        serverName: "example.org",
      });
    });
    expect(container.textContent).toContain("Joined — syncing #alpha:example.org…");

    // Clicking Cancel cancels the job via backend bridge
    const firstCancel = container.querySelector<HTMLButtonElement>(`[data-room-join-job="${op1}"] button`)!;
    await act(async () => {
      firstCancel.click();
      await Promise.resolve();
    });
    expect(mocks.cancelRoomJoin).toHaveBeenCalledWith(op1);
    expect(container.querySelector(`[data-room-join-job="${op1}"]`)).toBeNull();
  });

  it("recovers from join errors via Edit (refilling writable empty composer or falling back to AddRoomDialog) and Retry", async () => {
    const onOpenJoinByAddress = vi.fn();
    mocks.joinRoomByAddress.mockRejectedValueOnce(new CoreCommandError({
      kind: "MatrixApi",
      code: null,
      matrixErrorCode: "M_FORBIDDEN",
      httpStatusCode: 403,
      message: "Forbidden",
    }));

    // Mount a mock writable room composer in DOM alongside RoomJoinHost
    const composerShell = document.createElement("div");
    composerShell.setAttribute("data-message-composer", "room");
    const composerInput = document.createElement("div");
    composerInput.setAttribute("data-command-target", "composer-input");
    composerShell.appendChild(composerInput);
    document.body.appendChild(composerShell);

    try {
      await act(async () => {
        root.render(createElement(RoomJoinHost, { onOpenJoinByAddress }));
      });

      await act(async () => {
        useJoinOperationStore.getState().startJoin({
          clientId: "@me:matrix.org",
          address: "#private:example.org",
        });
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(container.querySelector('[data-room-join-status="error"]')).not.toBeNull();
      expect(container.textContent).toContain("You don't have permission to join this room.");

      // Edit while in writable room with empty composer -> refills /join in draft store
      const editBtn = Array.from(container.querySelectorAll("button")).find((b) => b.textContent === "Edit")!;
      await act(async () => {
        editBtn.click();
      });
      expect(useDraftStore.getState().entries[draftKey("@me:matrix.org", "!origin:matrix.org")]?.draft.text)
        .toBe("/join #private:example.org");
      expect(onOpenJoinByAddress).not.toHaveBeenCalled();

      // Now simulate a failed join while the composer already has a non-empty draft -> opens AddRoomDialog!
      changeDraft("@me:matrix.org", "!origin:matrix.org", { text: "existing draft" });
      mocks.joinRoomByAddress.mockRejectedValueOnce(new CoreCommandError({
        kind: "Timeout",
        code: null,
        matrixErrorCode: null,
        httpStatusCode: null,
        message: "Timed out",
      }));
      await act(async () => {
        useJoinOperationStore.getState().startJoin({
          clientId: "@me:matrix.org",
          address: "#slow:example.org",
        });
        await Promise.resolve();
        await Promise.resolve();
      });

      const editFallbackBtn = Array.from(container.querySelectorAll("button")).find((b) => b.textContent === "Edit")!;
      await act(async () => {
        editFallbackBtn.click();
      });
      expect(onOpenJoinByAddress).toHaveBeenCalledWith("#slow:example.org");
      expect(useDraftStore.getState().entries[draftKey("@me:matrix.org", "!origin:matrix.org")]?.draft.text)
        .toBe("existing draft");
    } finally {
      composerShell.remove();
    }
  });

  it("renders knock confirmation with Dismiss only (no Open button)", async () => {
    mocks.knockRoomByAddress.mockResolvedValueOnce("!knocked:example.org");

    await act(async () => {
      root.render(createElement(RoomJoinHost));
      useJoinOperationStore.getState().startKnock({
        clientId: "@me:matrix.org",
        address: "#guild:example.org",
        preview: {
          client_id: "@me:matrix.org",
          room_id: "!knocked:example.org",
          address: "#guild:example.org",
          display_name: "Private Guild",
          avatar_url: null,
          topic: null,
          room_type: RoomType.Default,
          is_direct: false,
          member_count: 5,
          membership: "Left",
          join_rule: "Knock",
          join_rule_raw: "knock",
          allowed_room_ids: [],
          can_join_restricted: false,
        },
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain("Access requested for Private Guild");
    expect(Array.from(container.querySelectorAll("button")).some((b) => b.textContent === "Open")).toBe(false);
    const dismissBtn = Array.from(container.querySelectorAll("button")).find((b) => b.textContent === "Dismiss")!;
    await act(async () => { dismissBtn.click(); });
    expect(container.querySelector("[data-room-join-host]")).toBeNull();
  });
});
