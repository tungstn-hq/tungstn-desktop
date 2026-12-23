import { describe, expect, it } from "vitest";
import type { SpaceBranchRoom } from "@/core/types";
import { RoomType } from "@/core/types";
import {
  spaceBranchRoomAddress,
  spaceContentsAction,
} from "./space-contents-action";

function room(
  overrides: Partial<SpaceBranchRoom> = {},
): SpaceBranchRoom {
  return {
    room_id: "!alice-and-bob:example.org",
    canonical_alias: null,
    name: "Alice and Bob",
    display_name: "Alice and Bob",
    topic: null,
    avatar_url: null,
    room_type: RoomType.Default,
    num_joined_members: 2,
    join_rule: "Public",
    allowed_room_ids: [],
    world_readable: true,
    guest_can_join: false,
    is_direct: false,
    children_count: 0,
    membership: "Unknown",
    via: [],
    suggested: false,
    ...overrides,
  };
}

describe("spaceContentsAction", () => {
  it("uses generated membership, room kind, and join-rule state", () => {
    expect(spaceContentsAction(room({ membership: "Joined" }))).toBe(
      "openRoom",
    );
    expect(
      spaceContentsAction(
        room({ membership: "Joined", room_type: RoomType.Space }),
      ),
    ).toBe("openSpace");
    expect(spaceContentsAction(room({ membership: "Invited" }))).toBe(
      "invite",
    );
    expect(spaceContentsAction(room({ membership: "Knocked" }))).toBe(
      "pending",
    );
    expect(spaceContentsAction(room({ join_rule: "Knock" }))).toBe("knock");
    expect(spaceContentsAction(room({ join_rule: "Private" }))).toBe(
      "unavailable",
    );
    expect(spaceContentsAction(room({ membership: "Banned" }))).toBe(
      "unavailable",
    );
  });

  it("preserves SDK via routing in room addresses", () => {
    expect(
      spaceBranchRoomAddress(
        room({ via: ["example.org", "matrix.example.org"] }),
      ),
    ).toBe(
      "!alice-and-bob:example.org?via=example.org&via=matrix.example.org",
    );
  });
});
