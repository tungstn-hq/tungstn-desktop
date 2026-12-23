import { describe, expect, it } from "vitest";
import { CoreCommandError } from "@/core/bridge/common";
import {
  RoomType,
  type RoomAccessPreview,
  type RoomSummary,
  type SpaceSummary,
} from "@/core/types";
import {
  classifyJoinPreview,
  classifyRoomAddress,
  classifyRoomJoinError,
  extractRoomAddressServerName,
  findLocalRoomAccessPreview,
  getJoinAccessMode,
  isRoomJoinCancelledError,
  resolveJoinTargetDisplayName,
} from "./room-join";

function makePreview(overrides: Partial<RoomAccessPreview> = {}): RoomAccessPreview {
  return {
    client_id: "@me:matrix.org",
    room_id: "!room:example.org",
    address: "#room:example.org",
    display_name: "Example Room",
    avatar_url: null,
    topic: "Topic",
    room_type: RoomType.Default,
    is_direct: false,
    member_count: 12,
    membership: "Left",
    join_rule: "Public",
    join_rule_raw: "public",
    allowed_room_ids: [],
    can_join_restricted: false,
    ...overrides,
  };
}

describe("classifyRoomAddress", () => {
  it("accepts aliases, room IDs, Room v12 serverless IDs, matrix.to links, and matrix: URIs", () => {
    expect(classifyRoomAddress("#room:example.org")).toEqual({
      status: "valid",
      raw: "#room:example.org",
      roomOrAlias: "#room:example.org",
      kind: "alias",
      serverName: "example.org",
      via: [],
    });

    expect(classifyRoomAddress("#老虎:example.org:8448")).toMatchObject({
      status: "valid",
      roomOrAlias: "#老虎:example.org:8448",
      serverName: "example.org:8448",
    });

    expect(classifyRoomAddress("!room:origin.example?via=resident.example&via=alt.example")).toEqual({
      status: "valid",
      raw: "!room:origin.example?via=resident.example&via=alt.example",
      roomOrAlias: "!room:origin.example",
      kind: "room-id",
      serverName: "resident.example",
      via: ["resident.example", "alt.example"],
    });

    // Room v12 serverless room ID (long hash or explicit via)
    expect(classifyRoomAddress("!room-reference-hash")).toMatchObject({
      status: "valid",
      roomOrAlias: "!room-reference-hash",
      kind: "room-id",
      serverName: null,
    });
    expect(classifyRoomAddress("!abc?via=matrix.org")).toMatchObject({
      status: "valid",
      roomOrAlias: "!abc",
      kind: "room-id",
      serverName: "matrix.org",
      via: ["matrix.org"],
    });

    // Percent-encoded matrix.to link with event segment & via
    expect(
      classifyRoomAddress("https://matrix.to/#/%23alias%3Aexample.org/%24old?via=one.test&via=two.test"),
    ).toEqual({
      status: "valid",
      raw: "https://matrix.to/#/%23alias%3Aexample.org/%24old?via=one.test&via=two.test",
      roomOrAlias: "#alias:example.org",
      kind: "alias",
      serverName: "example.org",
      via: ["one.test", "two.test"],
    });

    // matrix:r/ and matrix:roomid/ URIs
    expect(classifyRoomAddress("matrix:r/tungstn:matrix.org")).toEqual({
      status: "valid",
      raw: "matrix:r/tungstn:matrix.org",
      roomOrAlias: "#tungstn:matrix.org",
      kind: "alias",
      serverName: "matrix.org",
      via: [],
    });
    expect(
      classifyRoomAddress("matrix:roomid/room:example.org/e/old?via=first.example&via=second.example"),
    ).toEqual({
      status: "valid",
      raw: "matrix:roomid/room:example.org/e/old?via=first.example&via=second.example",
      roomOrAlias: "!room:example.org",
      kind: "room-id",
      serverName: "first.example",
      via: ["first.example", "second.example"],
    });

    expect(extractRoomAddressServerName("matrix:r/dev:chat.example.org")).toBe("chat.example.org");
  });

  it("classifies mid-typing prefixes as incomplete without syntax errors", () => {
    expect(classifyRoomAddress("")).toEqual({ status: "empty" });
    expect(classifyRoomAddress("#")).toMatchObject({
      status: "incomplete",
      canCompleteHomeserver: false,
      hintKind: "needs-server",
    });
    expect(classifyRoomAddress("#japanese_anime")).toEqual({
      status: "incomplete",
      canCompleteHomeserver: true,
      aliasLocalpart: "japanese_anime",
      hintKind: "alias-homeserver",
    });
    expect(classifyRoomAddress("#japanese_anime:")).toMatchObject({
      status: "incomplete",
      canCompleteHomeserver: false,
      hintKind: "needs-server",
    });
    expect(classifyRoomAddress("!abc")).toMatchObject({
      status: "incomplete",
      canCompleteHomeserver: false,
      hintKind: "needs-server",
    });
    expect(classifyRoomAddress("https://matrix.to/#/")).toMatchObject({
      status: "incomplete",
      canCompleteHomeserver: false,
      hintKind: "incomplete-uri",
    });
    expect(classifyRoomAddress("matrix:r/")).toMatchObject({
      status: "incomplete",
      hintKind: "incomplete-uri",
    });
    expect(classifyRoomAddress("matrix:roomid/abc")).toMatchObject({
      status: "incomplete",
      hintKind: "incomplete-uri",
    });

    // Mid-typing dots, hyphens, and 1-char URI prefixes stay calm incomplete
    expect(classifyRoomAddress("#rust:matrix.")).toMatchObject({ status: "incomplete", hintKind: "needs-server" });
    expect(classifyRoomAddress("#rust:my-")).toMatchObject({ status: "incomplete", hintKind: "needs-server" });
    expect(classifyRoomAddress("!room:example.")).toMatchObject({ status: "incomplete", hintKind: "needs-server" });
    expect(classifyRoomAddress("h")).toMatchObject({ status: "incomplete", hintKind: "incomplete-uri" });
    expect(classifyRoomAddress("m")).toMatchObject({ status: "incomplete", hintKind: "incomplete-uri" });
  });

  it("maintains strict parity with Rust MatrixToUri/MatrixUri parsing", () => {
    // Trailing slash on matrix.to matches Ruma MatrixToUri::parse
    expect(classifyRoomAddress("https://matrix.to/#/%23room%3Aexample.org/")).toMatchObject({
      status: "valid",
      roomOrAlias: "#room:example.org",
      serverName: "example.org",
    });
    // matrix.to rejects unknown query params like ?action=join and uppercase prefixes
    expect(classifyRoomAddress("https://matrix.to/#/%23room%3Aexample.org?action=join")).toEqual({
      status: "invalid",
      reason: "invalid-format",
    });
    expect(classifyRoomAddress("HTTPS://MATRIX.TO/#/%23room%3Aexample.org")).toEqual({
      status: "invalid",
      reason: "invalid-format",
    });
    // matrix: allows ?action=join and always prepends the sigil like Ruma MatrixId::parse_with_type
    expect(classifyRoomAddress("matrix:r/room:example.org?action=join")).toMatchObject({
      status: "valid",
      roomOrAlias: "#room:example.org",
    });
    expect(classifyRoomAddress("matrix:r/#room:example.org")).toMatchObject({
      status: "valid",
      roomOrAlias: "##room:example.org",
    });
    expect(classifyRoomAddress("matrix:roomid/!room:example.org")).toMatchObject({
      status: "valid",
      roomOrAlias: "!!room:example.org",
    });
  });

  it("distinguishes user IDs from malformed room addresses", () => {
    expect(classifyRoomAddress("@alice:example.org")).toEqual({
      status: "invalid",
      reason: "user-id",
    });
    expect(classifyRoomAddress("https://matrix.to/#/@alice:example.org")).toEqual({
      status: "invalid",
      reason: "user-id",
    });
    expect(classifyRoomAddress("matrix:u/alice:example.org")).toEqual({
      status: "invalid",
      reason: "user-id",
    });
    expect(classifyRoomAddress("room")).toEqual({
      status: "invalid",
      reason: "invalid-format",
    });
    expect(classifyRoomAddress("matrix:foo/bar")).toEqual({
      status: "invalid",
      reason: "invalid-format",
    });
    expect(classifyRoomAddress("#room:bad_port:99999")).toEqual({
      status: "invalid",
      reason: "invalid-format",
    });
  });
});

describe("join access classification & local preview lookup", () => {
  it("classifies every RoomAccessPreview membership and join rule state", () => {
    expect(classifyJoinPreview(makePreview({ membership: "Joined" }))).toBe("already-joined");
    expect(classifyJoinPreview(makePreview({ membership: "Invited" }))).toBe("invited");
    expect(classifyJoinPreview(makePreview({ membership: "Knocked" }))).toBe("knock-pending");
    expect(classifyJoinPreview(makePreview({ membership: "Banned" }))).toBe("banned");
    expect(getJoinAccessMode(makePreview({ membership: "Banned" }))).toBe("blocked");

    expect(classifyJoinPreview(makePreview({ join_rule: "Invite" }))).toBe("blocked-invite");
    expect(classifyJoinPreview(makePreview({ join_rule: "Private" }))).toBe("blocked-invite");
    expect(classifyJoinPreview(makePreview({ join_rule: "Restricted", can_join_restricted: false })))
      .toBe("blocked-restricted");
    expect(classifyJoinPreview(makePreview({ join_rule: "Restricted", can_join_restricted: true })))
      .toBe("joinable");
    expect(classifyJoinPreview(makePreview({ join_rule: "Knock" }))).toBe("knockable");
    expect(classifyJoinPreview(makePreview({ join_rule: "KnockRestricted", can_join_restricted: false })))
      .toBe("knockable");
    expect(classifyJoinPreview(makePreview({ join_rule: "KnockRestricted", can_join_restricted: true })))
      .toBe("joinable");
    expect(
      classifyJoinPreview(makePreview({
        membership: "Unknown",
        join_rule: "Unknown",
        join_rule_raw: null,
        member_count: 0,
        display_name: null,
      })),
    ).toBe("limited");
  });

  it("finds local joined rooms and spaces by room ID or canonical alias in 0ms", () => {
    const rooms = [
      {
        client_id: "@me:matrix.org",
        room_id: "!local:matrix.org",
        display_name: "Local Room",
        avatar_url: "mxc://matrix.org/r",
        topic: "Local topic",
        permalink: "https://matrix.to/#/%23local%3Amatrix.org",
        room_type: RoomType.Default,
        membership: "Joined",
        is_direct: false,
        member_count: 7,
      },
    ] as RoomSummary[];
    const spaces = [
      {
        client_id: "@me:matrix.org",
        space_id: "!space:matrix.org",
        display_name: "Local Space",
        avatar_url: "mxc://matrix.org/s",
        topic: "Space topic",
        permalink: "https://matrix.to/#/#community:matrix.org",
        membership: "Joined",
      },
    ] as SpaceSummary[];

    const byAlias = findLocalRoomAccessPreview(
      "@me:matrix.org",
      "#local:matrix.org",
      classifyRoomAddress("#local:matrix.org"),
      rooms,
      spaces,
    );
    expect(byAlias).toMatchObject({
      room_id: "!local:matrix.org",
      display_name: "Local Room",
      membership: "Joined",
    });

    const bySpaceAlias = findLocalRoomAccessPreview(
      "@me:matrix.org",
      "matrix:r/community:matrix.org",
      classifyRoomAddress("matrix:r/community:matrix.org"),
      rooms,
      spaces,
    );
    expect(bySpaceAlias).toMatchObject({
      room_id: "!space:matrix.org",
      display_name: "Local Space",
      room_type: RoomType.Space,
      membership: "Joined",
    });

    // Does not match aliases with different casing (Matrix alias localparts are case-sensitive)
    expect(
      findLocalRoomAccessPreview(
        "@me:matrix.org",
        "#LOCAL:matrix.org",
        classifyRoomAddress("#LOCAL:matrix.org"),
        rooms,
        spaces,
      ),
    ).toBeNull();

    // Does not leak rooms across accounts
    expect(
      findLocalRoomAccessPreview(
        "@other:matrix.org",
        "!local:matrix.org",
        classifyRoomAddress("!local:matrix.org"),
        rooms,
        spaces,
      ),
    ).toBeNull();
  });

  it("resolves human-readable target names from preview or parsed address", () => {
    expect(resolveJoinTargetDisplayName("#fallback:example.org", makePreview({ display_name: "Rust" }))).toBe("Rust");
    expect(resolveJoinTargetDisplayName("matrix:r/rust:matrix.org", null)).toBe("#rust:matrix.org");
  });
});

describe("classifyRoomJoinError", () => {
  it("identifies RoomJoinCancelled cleanly", () => {
    const cancelled = new CoreCommandError({
      kind: "Other",
      code: "RoomJoinCancelled",
      matrixErrorCode: null,
      httpStatusCode: null,
      message: "Join cancelled.",
    });
    expect(isRoomJoinCancelledError(cancelled)).toBe(true);
    expect(classifyRoomJoinError(cancelled, "example.org", "join").category).toBe("cancelled");
  });

  it("maps 404/M_NOT_FOUND to destructive blocking error", () => {
    const notFound = new CoreCommandError({
      kind: "MatrixApi",
      code: null,
      matrixErrorCode: "M_NOT_FOUND",
      httpStatusCode: 404,
      message: "Room alias not found",
    });
    expect(classifyRoomJoinError(notFound, "example.org", "preview")).toMatchObject({
      category: "not-found",
      blocksJoin: true,
      canJoinAnyway: false,
      tone: "destructive",
      message: "No room or space found on example.org.",
    });
  });

  it("maps 429/M_LIMIT_EXCEEDED with retryAfterMs seconds", () => {
    const rateLimited = new CoreCommandError({
      kind: "MatrixApi",
      code: null,
      matrixErrorCode: "M_LIMIT_EXCEEDED",
      httpStatusCode: 429,
      retryAfterMs: 4200,
      message: "Too many requests",
    });
    expect(classifyRoomJoinError(rateLimited, "example.org", "preview")).toMatchObject({
      category: "rate-limited",
      blocksJoin: false,
      canJoinAnyway: true,
      tone: "warning",
      retryAfterSeconds: 5,
      message: "Rate-limited. Try again in 5s.",
    });
  });

  it("keeps Timeout, Network, 502-504, and ambiguous 403 preview failures non-blocking with Join Anyway", () => {
    const errors = [
      new CoreCommandError({ kind: "Timeout", code: null, matrixErrorCode: null, httpStatusCode: null, message: "Timed out" }),
      new CoreCommandError({ kind: "Network", code: null, matrixErrorCode: null, httpStatusCode: null, message: "Offline" }),
      new CoreCommandError({ kind: "MatrixApi", code: null, matrixErrorCode: null, httpStatusCode: 503, message: "Unavailable" }),
      new CoreCommandError({ kind: "MatrixApi", code: null, matrixErrorCode: "M_FORBIDDEN", httpStatusCode: 403, message: "Forbidden" }),
    ];

    for (const err of errors) {
      expect(classifyRoomJoinError(err, "matrix.org", "preview")).toMatchObject({
        blocksJoin: false,
        canJoinAnyway: true,
        tone: "warning",
        message: "Couldn't reach matrix.org to preview.",
      });
    }

    // Actual join 403 IS a hard destructive error
    expect(classifyRoomJoinError(errors[3], "matrix.org", "join")).toMatchObject({
      category: "forbidden",
      blocksJoin: true,
      canJoinAnyway: false,
      tone: "destructive",
    });
  });
});
