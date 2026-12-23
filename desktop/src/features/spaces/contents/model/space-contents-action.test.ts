import { describe, expect, it } from "vitest";
import type { SpaceBranchRoom } from "@/core/types";
import { RoomType } from "@/core/types";
import {
  spaceBranchRoomAddress,
  spaceContentsAccessStatus,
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

  it("evaluates allowed_room_ids eligibility for Restricted and KnockRestricted rooms including joined spaces", () => {
    const parentSpaceId = "!parent-space:example.org";
    const otherSpaceId = "!other-space:example.org";
    const joinedRoomIds = new Set([parentSpaceId, "!general:example.org"]);

    // Restricted: eligible via joined parent space ID.
    expect(
      spaceContentsAction(
        room({
          join_rule: "Restricted",
          allowed_room_ids: [parentSpaceId],
        }),
        joinedRoomIds,
      ),
    ).toBe("join");

    // Restricted: ineligible when none of allowed_room_ids are joined.
    expect(
      spaceContentsAction(
        room({
          join_rule: "Restricted",
          allowed_room_ids: [otherSpaceId],
        }),
        joinedRoomIds,
      ),
    ).toBe("unavailable");

    // Restricted: fails open when server omits allowed_room_ids or joinedRoomIds is omitted.
    expect(
      spaceContentsAction(
        room({ join_rule: "Restricted", allowed_room_ids: [] }),
        joinedRoomIds,
      ),
    ).toBe("join");
    expect(
      spaceContentsAction(
        room({ join_rule: "Restricted", allowed_room_ids: [otherSpaceId] }),
      ),
    ).toBe("join");

    // KnockRestricted: upgrades to direct join when eligible.
    expect(
      spaceContentsAction(
        room({
          join_rule: "KnockRestricted",
          allowed_room_ids: [parentSpaceId],
        }),
        joinedRoomIds,
      ),
    ).toBe("join");

    // KnockRestricted: falls back to knock when ineligible or allowed_room_ids is empty.
    expect(
      spaceContentsAction(
        room({
          join_rule: "KnockRestricted",
          allowed_room_ids: [otherSpaceId],
        }),
        joinedRoomIds,
      ),
    ).toBe("knock");
    expect(
      spaceContentsAction(
        room({ join_rule: "KnockRestricted", allowed_room_ids: [] }),
        joinedRoomIds,
      ),
    ).toBe("knock");
  });

  it("classifies read-only access statuses and returns null for actionable rows", () => {
    const joinedRoomIds = new Set(["!parent-space:example.org"]);

    expect(
      spaceContentsAccessStatus(room({ membership: "Knocked" }), joinedRoomIds),
    ).toBe("requested");
    expect(
      spaceContentsAccessStatus(room({ membership: "Banned" }), joinedRoomIds),
    ).toBe("banned");
    expect(
      spaceContentsAccessStatus(room({ join_rule: "Invite" }), joinedRoomIds),
    ).toBe("inviteOnly");
    expect(
      spaceContentsAccessStatus(room({ join_rule: "Private" }), joinedRoomIds),
    ).toBe("private");
    expect(
      spaceContentsAccessStatus(
        room({
          join_rule: "Restricted",
          allowed_room_ids: ["!other-space:example.org"],
        }),
        joinedRoomIds,
      ),
    ).toBe("restricted");
    expect(
      spaceContentsAccessStatus(room({ join_rule: "Unknown" }), joinedRoomIds),
    ).toBe("limited");

    // Actionable rows return null.
    expect(
      spaceContentsAccessStatus(room({ membership: "Joined" }), joinedRoomIds),
    ).toBeNull();
    expect(
      spaceContentsAccessStatus(
        room({ membership: "Joined", room_type: RoomType.Space }),
        joinedRoomIds,
      ),
    ).toBeNull();
    expect(
      spaceContentsAccessStatus(room({ membership: "Invited" }), joinedRoomIds),
    ).toBeNull();
    expect(
      spaceContentsAccessStatus(room({ join_rule: "Public" }), joinedRoomIds),
    ).toBeNull();
    expect(
      spaceContentsAccessStatus(room({ join_rule: "Knock" }), joinedRoomIds),
    ).toBeNull();
    expect(
      spaceContentsAccessStatus(
        room({
          join_rule: "Restricted",
          allowed_room_ids: ["!parent-space:example.org"],
        }),
        joinedRoomIds,
      ),
    ).toBeNull();
    expect(
      spaceContentsAccessStatus(
        room({
          join_rule: "KnockRestricted",
          allowed_room_ids: ["!other-space:example.org"],
        }),
        joinedRoomIds,
      ),
    ).toBeNull();
    expect(
      spaceContentsAccessStatus(
        room({
          join_rule: "KnockRestricted",
          allowed_room_ids: ["!parent-space:example.org"],
        }),
        joinedRoomIds,
      ),
    ).toBeNull();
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
