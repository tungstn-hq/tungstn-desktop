import { describe, expect, it, vi } from "vitest";
import type {
  SpaceBranchRoom,
  SpaceBranchSnapshot,
} from "@/core/types";
import { RoomType } from "@/core/types";
import {
  SpaceContentsController,
  type SpaceBranchApi,
} from "./space-contents-controller";
import type { VisibleSpaceRoomRow } from "../model/visible-space-rows";

function room(
  roomId: string,
  name: string,
  roomType: SpaceBranchRoom["room_type"] = RoomType.Default,
): SpaceBranchRoom {
  return {
    room_id: roomId,
    canonical_alias: null,
    name,
    display_name: name,
    topic: null,
    avatar_url: null,
    room_type: roomType,
    num_joined_members: 2,
    join_rule: "Public",
    allowed_room_ids: [],
    world_readable: true,
    guest_can_join: false,
    is_direct: false,
    children_count: roomType === RoomType.Space ? 1 : 0,
    membership: "Joined",
    via: [],
    suggested: false,
  };
}

function snapshot(
  branchId: string,
  rooms: SpaceBranchRoom[],
): SpaceBranchSnapshot {
  return {
    client_id: "alice@example.org",
    branch_id: branchId,
    space_id: branchId,
    revision: 0,
    space: room(branchId, branchId, RoomType.Space),
    rooms,
    pagination: { Idle: { end_reached: true } },
  };
}

function visibleRow(
  controller: SpaceContentsController,
  name: string,
): VisibleSpaceRoomRow {
  const row = controller
    .getSnapshot()
    .items
    .find(
      (item): item is VisibleSpaceRoomRow =>
        item.kind === "room" && item.room.display_name === name,
    );
  if (!row) throw new Error(`Missing row ${name}`);
  return row;
}

describe("SpaceContentsController offline recovery", () => {
  it("retains cached rows and exposes a retryable branch error offline", async () => {
    const rootId = "!engineering:example.org";
    const platformId = "!platform:example.org";
    const snapshots: Record<string, SpaceBranchSnapshot> = {
      [rootId]: snapshot(rootId, [
        room(platformId, "Platform", RoomType.Space),
      ]),
      [platformId]: snapshot(platformId, [
        room("!general:example.org", "General"),
      ]),
    };
    const api = {
      open: vi.fn<SpaceBranchApi["open"]>(
        async (_clientId, branchId) => snapshots[branchId]!,
      ),
      snapshot: vi.fn<SpaceBranchApi["snapshot"]>(
        async (_clientId, branchId) => snapshots[branchId]!,
      ),
      paginate: vi.fn<SpaceBranchApi["paginate"]>(
        async (_clientId, branchId) => snapshots[branchId]!,
      ),
      reset: vi.fn<SpaceBranchApi["reset"]>(
        async (_clientId, branchId) => snapshots[branchId]!,
      ),
      close: vi.fn<SpaceBranchApi["close"]>(async () => undefined),
    } satisfies SpaceBranchApi;
    const controller = new SpaceContentsController({
      clientId: "alice@example.org",
      rootSpaceId: rootId,
      api,
    });

    await controller.open();
    await controller.expand(visibleRow(controller, "Platform"));
    api.reset.mockRejectedValueOnce(new Error("Offline"));
    await controller.reset(platformId);

    expect(visibleRow(controller, "General")).toBeDefined();
    expect(
      controller
        .getSnapshot()
        .items.some(
          (item) =>
            item.kind === "branchStatus"
            && item.branchId === platformId
            && item.status === "error",
        ),
    ).toBe(true);
  });
});
