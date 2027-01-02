import { describe, expect, it } from "vitest";
import { RoomType, type RoomSummary } from "@/core/types";
import {
  MAX_SPACE_WARMING_CANDIDATES,
  SCORE_DORMANT_OR_MUTED_PENALTY,
  SCORE_FRESH_24H,
  SCORE_FRESH_7D,
  SCORE_HIGHLIGHT,
  SCORE_NAVIGATION_MEMORY,
  SCORE_UNMUTED_UNREAD,
  SCORE_VIEWPORT_BASE,
  SCORE_VIEWPORT_DECAY,
  SPACE_WARMING_DORMANT_30D_MS,
  SPACE_WARMING_RECENT_24H_MS,
  SPACE_WARMING_RECENT_7D_MS,
  rankSpaceWarmingCandidates,
} from "./space-warming-ranking";

const NOW_MS = 1_700_000_000_000;

function makeRoom(overrides: Partial<RoomSummary> = {}): RoomSummary {
  return {
    client_id: "client-1",
    room_id: "!room:example.com",
    display_name: "General",
    avatar_url: null,
    topic: null,
    permalink: null,
    room_version: "10",
    upgrade: {
      predecessor_room_id: null,
      successor_room_id: null,
      successor_reason: null,
    },
    room_type: RoomType.Default,
    membership: "Joined",
    is_encrypted: false,
    is_direct: false,
    is_marked_unread: false,
    invite_sender_id: null,
    can_invite: true,
    unread_count: 0,
    highlight_count: 0,
    last_event_timestamp: NOW_MS - 10 * 24 * 60 * 60 * 1000, // 10 days old (neither fresh nor dormant)
    last_event_preview: null,
    push_rule: "Notify",
    member_count: 10,
    ...overrides,
  };
}

describe("rankSpaceWarmingCandidates", () => {
  it("excludes active, non-joined, superseded, non-chat/voice, DM (in space/otherRooms), and already-warm rooms", () => {
    const rooms: RoomSummary[] = [
      makeRoom({ room_id: "!active:example.com" }),
      makeRoom({ room_id: "!invited:example.com", membership: "Invited" }),
      makeRoom({
        room_id: "!upgraded:example.com",
        upgrade: {
          predecessor_room_id: null,
          successor_room_id: "!new:example.com",
          successor_reason: "upgraded",
        },
      }),
      makeRoom({ room_id: "!space:example.com", room_type: RoomType.Space }),
      makeRoom({ room_id: "!album:example.com", room_type: RoomType.PhotoAlbum }),
      makeRoom({ room_id: "!dm:example.com", is_direct: true }),
      makeRoom({ room_id: "!warm-keyed:example.com" }),
      makeRoom({ room_id: "!warm-plain:example.com" }),
      makeRoom({ room_id: "!eligible-text:example.com" }),
      makeRoom({ room_id: "!eligible-voice:example.com", room_type: RoomType.VoipRoom, member_count: 4 }),
    ];

    const result = rankSpaceWarmingCandidates({
      rooms,
      activeRoomId: "!active:example.com",
      scopeKey: "space:!space-1:example.com",
      warmTimelineRoomKeys: new Set([
        "client-1:!warm-keyed:example.com",
        "!warm-plain:example.com",
      ]),
      sessionVisitedRoomIds: [],
      collapsedSections: { roomsOpen: true, voiceOpen: true },
      nowMs: NOW_MS,
    });

    expect(result.map((c) => ({ roomId: c.roomId, kind: c.kind, memberCount: c.memberCount }))).toEqual([
      { roomId: "!eligible-text:example.com", kind: "text", memberCount: 10 },
      { roomId: "!eligible-voice:example.com", kind: "voice", memberCount: 4 },
    ]);
  });

  it("includes joined DMs in home mode", () => {
    const rooms: RoomSummary[] = [
      makeRoom({ room_id: "!dm1:example.com", is_direct: true }),
      makeRoom({ room_id: "!dm-invited:example.com", is_direct: true, membership: "Invited" }),
    ];

    const result = rankSpaceWarmingCandidates({
      rooms,
      activeRoomId: null,
      scopeKey: "home",
      warmTimelineRoomKeys: new Set(),
      sessionVisitedRoomIds: [],
      collapsedSections: { roomsOpen: false, voiceOpen: false },
      nowMs: NOW_MS,
    });

    expect(result.map((c) => c.roomId)).toEqual(["!dm1:example.com"]);
  });

  it("excludes rooms in collapsed sections unless they have highlights", () => {
    const rooms: RoomSummary[] = [
      makeRoom({ room_id: "!text-plain:example.com" }),
      makeRoom({ room_id: "!text-highlighted:example.com", highlight_count: 2 }),
      makeRoom({ room_id: "!voice-plain:example.com", room_type: RoomType.VoipRoom }),
      makeRoom({ room_id: "!voice-highlighted:example.com", room_type: RoomType.VoipRoom }),
    ];

    const result = rankSpaceWarmingCandidates({
      rooms,
      activeRoomId: null,
      scopeKey: "space:!s1:example.com",
      warmTimelineRoomKeys: new Set(),
      sessionVisitedRoomIds: [],
      collapsedSections: { roomsOpen: false, voiceOpen: false },
      notificationCounts: {
        "client-1:!voice-highlighted:example.com": { unread: 1, highlights: 1 },
      },
      nowMs: NOW_MS,
    });

    expect(result.map((c) => c.roomId)).toEqual([
      "!voice-highlighted:example.com",
      "!text-highlighted:example.com",
    ]);
  });

  it("applies exact scoring weights for memory, session recency, highlights, unmuted unread, rank, freshness, and muted/dormant penalties", () => {
    const scopeKey = "space:!s1:example.com";
    const rooms: RoomSummary[] = [
      // rank 0: remembered (+300) + rank0 (+100) = 400
      makeRoom({ room_id: "!remembered:example.com" }),
      // rank 1: session visit index 0 (+300) + rank1 (+92) = 392
      makeRoom({ room_id: "!recent-0:example.com" }),
      // rank 2: session visit index 1 (+260) + rank2 (+84) = 344
      makeRoom({ room_id: "!recent-1:example.com" }),
      // rank 3: highlight (+220) + unmuted unread (+130) + rank3 (+76) = 426
      makeRoom({ room_id: "!highlighted:example.com", highlight_count: 1, unread_count: 3 }),
      // rank 4: marked unread (+130) + rank4 (+68) + <24h (+40) = 238
      makeRoom({
        room_id: "!marked-unread:example.com",
        is_marked_unread: true,
        last_event_timestamp: NOW_MS - SPACE_WARMING_RECENT_24H_MS + 1_000,
      }),
      // rank 5: <7d (+15) + rank5 (+60) = 75
      makeRoom({
        room_id: "!fresh-7d:example.com",
        last_event_timestamp: NOW_MS - SPACE_WARMING_RECENT_7D_MS + 1_000,
      }),
      // rank 6: muted & unvisited (-200) + rank6 (+52) + unread ignored because muted = -148
      makeRoom({
        room_id: "!muted-unvisited:example.com",
        push_rule: "DontNotify",
        unread_count: 5,
      }),
      // rank 7: dormant >30d (-200) + rank7 (+44) = -156
      makeRoom({
        room_id: "!dormant:example.com",
        last_event_timestamp: NOW_MS - SPACE_WARMING_DORMANT_30D_MS - 1_000,
      }),
    ];

    const result = rankSpaceWarmingCandidates({
      rooms,
      activeRoomId: null,
      scopeKey,
      lastRoomByScope: { [`client-1:${scopeKey}`]: "!remembered:example.com" },
      warmTimelineRoomKeys: new Set(),
      sessionVisitedRoomIds: ["!recent-0:example.com", "!recent-1:example.com"],
      collapsedSections: { roomsOpen: true, voiceOpen: true },
      nowMs: NOW_MS,
    });

    const scoresById = Object.fromEntries(result.map((c) => [c.roomId, c.score]));

    expect(scoresById["!remembered:example.com"]).toBe(
      SCORE_NAVIGATION_MEMORY + SCORE_VIEWPORT_BASE,
    );
    expect(scoresById["!recent-0:example.com"]).toBe(
      300 + (SCORE_VIEWPORT_BASE - 1 * SCORE_VIEWPORT_DECAY),
    );
    expect(scoresById["!recent-1:example.com"]).toBe(
      260 + (SCORE_VIEWPORT_BASE - 2 * SCORE_VIEWPORT_DECAY),
    );
    expect(scoresById["!highlighted:example.com"]).toBe(
      SCORE_HIGHLIGHT + SCORE_UNMUTED_UNREAD + (SCORE_VIEWPORT_BASE - 3 * SCORE_VIEWPORT_DECAY),
    );
    expect(scoresById["!marked-unread:example.com"]).toBe(
      SCORE_UNMUTED_UNREAD + (SCORE_VIEWPORT_BASE - 4 * SCORE_VIEWPORT_DECAY) + SCORE_FRESH_24H,
    );
    expect(scoresById["!fresh-7d:example.com"]).toBe(
      (SCORE_VIEWPORT_BASE - 5 * SCORE_VIEWPORT_DECAY) + SCORE_FRESH_7D,
    );
    expect(scoresById["!muted-unvisited:example.com"]).toBe(
      (SCORE_VIEWPORT_BASE - 6 * SCORE_VIEWPORT_DECAY) + SCORE_DORMANT_OR_MUTED_PENALTY,
    );
    expect(scoresById["!muted-unvisited:example.com"]).toBeLessThan(0);
    expect(scoresById["!dormant:example.com"]).toBe(
      (SCORE_VIEWPORT_BASE - 7 * SCORE_VIEWPORT_DECAY) + SCORE_DORMANT_OR_MUTED_PENALTY,
    );
    expect(scoresById["!dormant:example.com"]).toBeLessThan(0);

    // Ordered descending by score
    expect(result.map((c) => c.roomId)).toEqual([
      "!highlighted:example.com",
      "!remembered:example.com",
      "!recent-0:example.com",
      "!recent-1:example.com",
      "!marked-unread:example.com",
      "!fresh-7d:example.com",
      "!muted-unvisited:example.com",
      "!dormant:example.com",
    ]);
  });

  it("does not apply unvisited muted penalty when a muted room was visited or remembered", () => {
    const rooms = [
      makeRoom({ room_id: "!muted-visited:example.com", push_rule: "DontNotify" }),
    ];

    const result = rankSpaceWarmingCandidates({
      rooms,
      activeRoomId: null,
      scopeKey: "space:!s1:example.com",
      warmTimelineRoomKeys: new Set(),
      sessionVisitedRoomIds: ["!muted-visited:example.com"],
      collapsedSections: { roomsOpen: true, voiceOpen: true },
      nowMs: NOW_MS,
    });

    expect(result[0]?.score).toBe(300 + SCORE_VIEWPORT_BASE);
  });

  it("breaks score ties deterministically by lastEventTs desc then sidebar rank asc, and truncates to 12", () => {
    // Place 16 rooms starting at rank >= 12 so all tail rooms have score 0 (same viewport rank 0)
    const rooms: RoomSummary[] = [];
    for (let i = 0; i < 16; i += 1) {
      rooms.push(
        makeRoom({
          room_id: `!room-${i}:example.com`,
          last_event_timestamp: NOW_MS - 10 * 24 * 60 * 60 * 1000 - i * 1_000,
        }),
      );
    }

    const truncated = rankSpaceWarmingCandidates({
      rooms,
      activeRoomId: null,
      scopeKey: "space:!s1:example.com",
      warmTimelineRoomKeys: new Set(),
      sessionVisitedRoomIds: [],
      collapsedSections: { roomsOpen: true, voiceOpen: true },
      nowMs: NOW_MS,
    });

    expect(truncated).toHaveLength(MAX_SPACE_WARMING_CANDIDATES);

    // Explicit tie-break test: 14 rooms where indices 12 and 13 have identical score (0)
    // and index 13 has a newer timestamp than index 12.
    const tieRooms: RoomSummary[] = Array.from({ length: 14 }, (_, i) =>
      makeRoom({
        room_id: `!tie-${i}:example.com`,
        last_event_timestamp: NOW_MS - 10 * 24 * 60 * 60 * 1000,
      }),
    );
    // Exclude indices 0..11 via warmTimelineRoomKeys so only 12 and 13 remain with score 0
    const warmKeys = new Set(Array.from({ length: 12 }, (_, i) => `client-1:!tie-${i}:example.com`));
    tieRooms[12] = makeRoom({
      room_id: "!tie-older:example.com",
      last_event_timestamp: NOW_MS - 12 * 24 * 60 * 60 * 1000,
    });
    tieRooms[13] = makeRoom({
      room_id: "!tie-newer:example.com",
      last_event_timestamp: NOW_MS - 10 * 24 * 60 * 60 * 1000,
    });
    tieRooms.push(
      makeRoom({
        room_id: "!tie-same-ts-later:example.com",
        last_event_timestamp: NOW_MS - 10 * 24 * 60 * 60 * 1000,
      }),
    );

    const tieResult = rankSpaceWarmingCandidates({
      rooms: tieRooms,
      activeRoomId: null,
      scopeKey: "space:!s1:example.com",
      warmTimelineRoomKeys: warmKeys,
      sessionVisitedRoomIds: [],
      collapsedSections: { roomsOpen: true, voiceOpen: true },
      nowMs: NOW_MS,
    });

    expect(tieResult.map((c) => c.roomId)).toEqual([
      "!tie-newer:example.com",
      "!tie-same-ts-later:example.com",
      "!tie-older:example.com",
    ]);
  });

  it("masks stale highlights on muted rooms so they stay negative-score and respect collapsed sections", () => {
    const rooms = [
      makeRoom({
        room_id: "!muted-stale-highlight:example.com",
        push_rule: "DontNotify",
        highlight_count: 5,
        unread_count: 10,
      }),
    ];

    const openResult = rankSpaceWarmingCandidates({
      rooms,
      activeRoomId: null,
      scopeKey: "space:!s1:example.com",
      warmTimelineRoomKeys: new Set(),
      sessionVisitedRoomIds: [],
      collapsedSections: { roomsOpen: true, voiceOpen: true },
      nowMs: NOW_MS,
    });
    expect(openResult).toHaveLength(1);
    expect(openResult[0]?.score).toBe(SCORE_VIEWPORT_BASE + SCORE_DORMANT_OR_MUTED_PENALTY);
    expect(openResult[0]!.score).toBeLessThan(0);

    const collapsedResult = rankSpaceWarmingCandidates({
      rooms,
      activeRoomId: null,
      scopeKey: "space:!s1:example.com",
      warmTimelineRoomKeys: new Set(),
      sessionVisitedRoomIds: [],
      collapsedSections: { roomsOpen: false, voiceOpen: true },
      nowMs: NOW_MS,
    });
    expect(collapsedResult).toEqual([]);
  });
});
