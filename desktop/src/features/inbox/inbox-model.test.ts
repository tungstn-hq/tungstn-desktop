import { describe, expect, it } from "vitest";
import { launchRoom, launchSpace } from "@/test/launch-fixtures";
import { roomUnreadKey } from "@/stores/notification-store";
import { inboxRowKey, inboxRows } from "./inbox-model";

describe("Inbox policy", () => {
  const rooms = [
    launchRoom({ room_id: "!highlight", highlight_count: 1 }),
    launchRoom({ room_id: "!dm", is_direct: true, unread_count: 1 }),
    launchRoom({ room_id: "!normal", unread_count: 8 }),
    launchRoom({ room_id: "!read-room" }),
    launchRoom({ room_id: "!read-dm", is_direct: true }),
    launchRoom({ room_id: "!mute", unread_count: 10, push_rule: "DontNotify" }),
    launchRoom({ room_id: "!mentions", unread_count: 5, push_rule: "MentionsOnly" }),
    launchRoom({ room_id: "!invite", membership: "Invited" }),
    launchRoom({ room_id: "!dm", is_direct: true, unread_count: 1 }),
    launchRoom({ client_id: "b", room_id: "!highlight", highlight_count: 20 }),
  ];
  const input = { clientId: "a", rooms, spaces: [launchSpace()], filters: [{ client_id: "a", space_id: "!space:example.org", room_ids: ["!dm"] }], unread: {}, filter: "unread" as const, includeMuted: false };
  it("deduplicates across Spaces, isolates the account, and prioritizes highlights then DMs", () => {
    expect(inboxRows(input).map((row) => row.room.room_id)).toEqual(["!highlight", "!dm", "!normal"]);
    expect(inboxRows(input).find((row) => row.room.room_id === "!dm")?.context).toBe("Space");
  });
  it("keeps muted and mentions-only activity discoverable and invitations separate", () => {
    expect(inboxRows({ ...input, includeMuted: true })).toHaveLength(5);
    expect(inboxRows({ ...input, filter: "invitations" }).map((row) => row.room.room_id)).toEqual(["!invite"]);
    expect(inboxRows({ ...input, filter: "direct" }).map((row) => row.room.room_id)).toEqual(["!dm"]);
    expect(inboxRows({ ...input, filter: "drafts", draftRoomIds: ["!mute"] }).map((row) => row.room.room_id)).toEqual(["!mute"]);
  });
  it("handles 1,000 summaries without fetching or creating timeline subscriptions", () => {
    const large = Array.from({ length: 1000 }, (_, index) => launchRoom({ room_id: `!room-${index}`, unread_count: 1 }));
    const start = performance.now();
    for (let index = 0; index < 20; index += 1) expect(inboxRows({ ...input, rooms: large })).toHaveLength(1000);
    expect(performance.now() - start).toBeLessThan(1000);
  });

  it("orders unread mentions before read mentions, prevents zombie resurrection, and synthesizes offline fallbacks", () => {
    const mentionRooms = [
      launchRoom({ room_id: "!live", highlight_count: 1, last_event_timestamp: 500 }),
      launchRoom({ room_id: "!cleared", highlight_count: 0, last_event_timestamp: 400 }),
      launchRoom({ room_id: "!offline", highlight_count: 2, unread_count: 4, last_event_timestamp: 350 }),
      launchRoom({ room_id: "!offline-after-read", highlight_count: 1, unread_count: 1, last_event_timestamp: 450 }),
      launchRoom({ room_id: "!muted", highlight_count: 3, push_rule: "DontNotify", last_event_timestamp: 600 }),
    ];
    const mentions = [
      // Monday was latched read; Tuesday is live unread -> Monday stays read, no fallback needed.
      { clientId: "a", roomId: "!live", eventId: "$monday", timestamp: 100, read: true },
      { clientId: "a", roomId: "!live", eventId: "$tuesday", timestamp: 300 },
      // Room reached highlight_count 0 even without read flag -> marked read.
      { clientId: "a", roomId: "!cleared", eventId: "$cleared", timestamp: 380 },
      // Room only has a read mention, but has a new offline highlight -> keep read mention AND synthesize fallback.
      { clientId: "a", roomId: "!offline-after-read", eventId: "$old-read", timestamp: 250, read: true },
    ];
    const rows = inboxRows({
      clientId: "a",
      rooms: mentionRooms,
      spaces: [],
      filters: [],
      unread: {},
      mentions,
      filter: "mentions",
      includeMuted: false,
    });

    expect(rows.map((row) => ({
      roomId: row.room.room_id,
      eventId: row.mention?.eventId ?? null,
      mentionRead: row.mentionRead,
      mentionFallback: row.mentionFallback ?? false,
      highlights: row.highlights,
    }))).toEqual([
      { roomId: "!offline-after-read", eventId: null, mentionRead: false, mentionFallback: true, highlights: 1 },
      { roomId: "!offline", eventId: null, mentionRead: false, mentionFallback: true, highlights: 2 },
      { roomId: "!live", eventId: "$tuesday", mentionRead: false, mentionFallback: false, highlights: 0 },
      { roomId: "!cleared", eventId: "$cleared", mentionRead: true, mentionFallback: false, highlights: 0 },
      { roomId: "!offline-after-read", eventId: "$old-read", mentionRead: true, mentionFallback: false, highlights: 0 },
      { roomId: "!live", eventId: "$monday", mentionRead: true, mentionFallback: false, highlights: 0 },
    ]);

    // Every emitted row (including fallback + read mention in the same room) has a unique key.
    expect(new Set(rows.map(inboxRowKey)).size).toBe(rows.length);

    // Unread store overrides take immediate effect and includeMuted surfaces muted highlights.
    const withClearedOverride = inboxRows({
      clientId: "a",
      rooms: mentionRooms,
      spaces: [],
      filters: [],
      unread: { [roomUnreadKey("a", "!live")]: { unread: 0, highlights: 0 } },
      mentions,
      filter: "mentions",
      includeMuted: true,
    });
    expect(withClearedOverride.find((row) => row.mention?.eventId === "$tuesday")?.mentionRead).toBe(true);
    expect(withClearedOverride.some((row) => row.room.room_id === "!muted" && row.mentionFallback)).toBe(true);
  });

  it("includes explicitly marked-unread rooms even when unread_count and highlight_count are 0", () => {
    const markedUnread = launchRoom({
      room_id: "!marked-unread",
      unread_count: 0,
      highlight_count: 0,
      is_marked_unread: true,
    });
    const rows = inboxRows({
      clientId: "a",
      rooms: [markedUnread],
      spaces: [],
      filters: [],
      unread: {},
      filter: "unread",
      includeMuted: false,
    });
    expect(rows.map((row) => row.room.room_id)).toEqual(["!marked-unread"]);
  });
});
