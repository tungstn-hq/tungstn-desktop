import { describe, expect, it, vi } from "vitest";
import { RoomType } from "@/core/types";
import type { OutdatedSpaceChild } from "../contents/model/space-room-upgrades";
import {
  updateOutdatedSpaceChildLinks,
  updateSpaceChildLink,
} from "./update-space-child-links";

function makeTarget(
  oldRoomId: string,
  successorId: string,
  overrides?: Partial<OutdatedSpaceChild["replacement"]>,
): OutdatedSpaceChild {
  return {
    row: {
      kind: "room",
      key: `!space:example.org/${oldRoomId}`,
      parentSpaceId: "!space:example.org",
      path: ["!space:example.org", oldRoomId],
      level: 1,
      expanded: false,
      expandable: false,
      repeatedAncestor: false,
      depthLimited: false,
      room: {
        room_id: oldRoomId,
        canonical_alias: null,
        name: "De Stinkhoek",
        display_name: "De Stinkhoek",
        topic: null,
        avatar_url: null,
        room_type: RoomType.VoipRoom,
        num_joined_members: 4,
        join_rule: "Public",
        allowed_room_ids: [],
        world_readable: false,
        guest_can_join: false,
        is_direct: false,
        children_count: 0,
        membership: "Joined",
        via: [],
        suggested: false,
      },
    },
    replacement: {
      successorId,
      successorSummary: null,
      isJoinedToSuccessor: true,
      successorAlreadyInBranch: false,
      canUpdateLink: true,
      ...overrides,
    },
  };
}

describe("update-space-child-links", () => {
  it("adds the replacement before removing the old link", async () => {
    const order: string[] = [];
    const addChild = vi.fn(async (_clientId: string, _spaceId: string, childId: string) => {
      order.push(`add:${childId}`);
    });
    const removeChild = vi.fn(async (_clientId: string, _spaceId: string, childId: string) => {
      order.push(`remove:${childId}`);
    });

    await updateSpaceChildLink({
      clientId: "client-1",
      parentSpaceId: "!space:example.org",
      oldChildId: "!old:example.org",
      successorId: "!v12-new",
      successorAlreadyInBranch: false,
      addChild,
      removeChild,
    });

    expect(order).toEqual(["add:!v12-new", "remove:!old:example.org"]);
  });

  it("does not remove the old link when adding the replacement fails", async () => {
    const addChild = vi.fn().mockRejectedValue(new Error("permission denied"));
    const removeChild = vi.fn().mockResolvedValue(undefined);

    await expect(
      updateSpaceChildLink({
        clientId: "client-1",
        parentSpaceId: "!space:example.org",
        oldChildId: "!old:example.org",
        successorId: "!v12-new",
        successorAlreadyInBranch: false,
        addChild,
        removeChild,
      }),
    ).rejects.toThrow("permission denied");

    expect(removeChild).not.toHaveBeenCalled();
  });

  it("skips addChild when the replacement is already linked or added earlier in the same batch", async () => {
    const addChild = vi.fn().mockResolvedValue(undefined);
    const removeChild = vi.fn().mockResolvedValue(undefined);

    const result = await updateOutdatedSpaceChildLinks(
      "client-1",
      "!space:example.org",
      [
        makeTarget("!v10:example.org", "!v12-new"),
        makeTarget("!v11:example.org", "!v12-new"),
        makeTarget("!dup-old:example.org", "!dup-new", {
          successorAlreadyInBranch: true,
        }),
        makeTarget("!unjoined-old:example.org", "!unjoined-new", {
          isJoinedToSuccessor: false,
          canUpdateLink: false,
        }),
      ],
      { addChild, removeChild },
    );

    expect(addChild).toHaveBeenCalledTimes(1);
    expect(addChild).toHaveBeenCalledWith("client-1", "!space:example.org", "!v12-new");
    expect(removeChild).toHaveBeenCalledTimes(3);
    expect(result.successfulIds).toEqual([
      "!v10:example.org",
      "!v11:example.org",
      "!dup-old:example.org",
    ]);
    expect(result.failures.size).toBe(0);
  });
});
