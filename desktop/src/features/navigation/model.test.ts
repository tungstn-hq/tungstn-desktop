import { describe, expect, it } from "vitest";
import { launchRoom, launchSpace } from "@/test/launch-fixtures";
import { parseDestination, resolveDestination, type Destination } from "./model";

const roomTarget: Destination = { kind: "room", roomId: "!room:example.org", context: { spaceId: "!space:example.org", otherRooms: false } };
describe("account-qualified destinations", () => {
  it("rejects corrupt records and preserves supported distinct destinations", () => {
    expect(parseDestination({ kind: "room", roomId: 1 })).toBeNull();
    expect(parseDestination({ kind: "room", roomId: "!room", context: false })).toBeNull();
    for (const kind of ["inbox", "messages", "otherRooms"] as const) expect(parseDestination({ kind })).toEqual({ kind });
  });
  it("retains missing targets in partial data and does not use another account's matching room ID", () => {
    expect(resolveDestination("a", roomTarget, [launchRoom({ client_id: "b" })], [], [])).toBe("pending");
    expect(resolveDestination("a", roomTarget, [], [], [])).toBe("pending");
  });
  it("validates membership and preserves invite navigation without a membership mutation", () => {
    expect(resolveDestination("a", roomTarget, [launchRoom({ membership: "Left" })], [], [])).toBe("unavailable");
    expect(resolveDestination("a", roomTarget, [launchRoom({ membership: "Invited", is_direct: true })], [], [])).toMatchObject({ kind: "room", context: { spaceId: null, otherRooms: false } });
    expect(resolveDestination("a", { kind: "space", spaceId: "!space:example.org" }, [], [launchSpace({ membership: "Left" })], [])).toBe("unavailable");
  });
  it("resolves room and Space successors using existing upgrade projections", () => {
    const old = launchRoom({ upgrade: { predecessor_room_id: null, successor_room_id: "!new", successor_reason: null } });
    const next = launchRoom({ room_id: "!new" });
    const space = launchSpace();
    expect(resolveDestination("a", roomTarget, [old, next], [space], [{ client_id: "a", space_id: space.space_id, room_ids: [next.room_id] }])).toMatchObject({ roomId: "!new", context: { spaceId: space.space_id } });
    expect(resolveDestination("a", roomTarget, [next, old], [], [])).toMatchObject({ context: { spaceId: null, otherRooms: true } });
    expect(resolveDestination("a", roomTarget, [old, next], [], [], true)).toMatchObject({ roomId: old.room_id });
  });
});
