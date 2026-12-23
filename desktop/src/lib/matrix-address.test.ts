import { describe, expect, it } from "vitest";
import type { RoomSummary, SpaceSummary } from "@/core/types";
import {
  homeserverFromClientId,
  roomAddress,
  roomAddressWithHomeserver,
  roomCanonicalAlias,
  spaceAddress,
} from "./matrix-address";

describe("matrix address helpers", () => {
  it("keeps room IDs that already include a homeserver", () => {
    expect(roomAddressWithHomeserver("!room:example.org", "alice@example.com")).toBe("!room:example.org");
  });

  it("keeps serverless room IDs unchanged", () => {
    expect(roomAddressWithHomeserver("!room", "alice@example.org")).toBe("!room");
  });

  it("adds a homeserver to non-room address fragments from Tungstn client ids", () => {
    expect(roomAddressWithHomeserver("#room", "alice@example.org")).toBe("#room:example.org");
  });

  it("adds a homeserver to non-room address fragments from Matrix user ids", () => {
    expect(roomAddressWithHomeserver("#room", "@alice:example.org")).toBe("#room:example.org");
  });

  it("extracts homeservers from known client id forms", () => {
    expect(homeserverFromClientId("alice@example.org")).toBe("example.org");
    expect(homeserverFromClientId("@alice:example.org")).toBe("example.org");
  });

  it("prefers SDK-generated room and space permalinks", () => {
    expect(roomAddress({
      client_id: "alice@example.org",
      room_id: "!room:example.org",
      permalink: "https://matrix.to/#/!room:example.org?via=example.org",
    } as RoomSummary)).toBe("https://matrix.to/#/!room:example.org?via=example.org");

    expect(spaceAddress({
      client_id: "alice@example.org",
      space_id: "!space:example.org",
      permalink: "https://matrix.to/#/!space:example.org?via=example.org",
    } as SpaceSummary)).toBe("https://matrix.to/#/!space:example.org?via=example.org");
  });

  it("extracts canonical room aliases from matrix.to permalinks and ignores room-id links", () => {
    expect(roomCanonicalAlias({ permalink: "https://matrix.to/#/%23stinkhoek:matrix.tungstn.io" }))
      .toBe("#stinkhoek:matrix.tungstn.io");
    expect(roomCanonicalAlias({ permalink: "https://matrix.to/#/#stinkhoek:matrix.tungstn.io" }))
      .toBe("#stinkhoek:matrix.tungstn.io");
    expect(roomCanonicalAlias({ permalink: "https://matrix.to/#/%23project%2Fdesign%3Aexample.org?via=example.org" }))
      .toBe("#project/design:example.org");
    expect(roomCanonicalAlias({ permalink: "https://matrix.to/#/!room:example.org?via=example.org" }))
      .toBeNull();
    expect(roomCanonicalAlias({ permalink: null })).toBeNull();
  });
});
