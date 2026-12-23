import { describe, expect, it, vi } from "vitest";
import { DeliveredNotificationLedger } from "./notification-ledger";

describe("delivered notification identity", () => {
  it("rehydrates only mention identities after an immediate shutdown flush", async () => {
    let saved: string | null = null;
    const ledger = new DeliveredNotificationLedger(async (command, args) => {
      if (command === "set_preference") saved = (args as { value: string }).value;
      return saved;
    });
    await ledger.load();
    const event = { client_id: "reader", room_id: "!room", id: "$mention", timestamp: 8, mention: true as const };
    ledger.remember(event);
    ledger.remember({ ...event, id: "$ordinary", mention: undefined });
    await ledger.flush();
    const restored = new DeliveredNotificationLedger(async () => saved);
    await restored.load();
    expect(restored.mentions("reader")).toEqual([{ clientId: "reader", roomId: "!room", eventId: "$mention", timestamp: 8 }]);
    expect(restored.mentions("other")).toEqual([]);
    expect(restored.remember(event)).toBe(false);
  });

  it("latches mention_read while preserving deduplication and surviving persistence", async () => {
    let saved: string | null = null;
    const invoke = vi.fn(async (command: string, args: unknown) => {
      if (command === "set_preference") saved = (args as { value: string }).value;
      return saved;
    });
    const ledger = new DeliveredNotificationLedger(invoke);
    try {
      await ledger.load();
      const monday = { client_id: "reader", room_id: "!room", id: "$monday", timestamp: 100, mention: true as const };
      const tuesday = { client_id: "reader", room_id: "!room", id: "$tuesday", timestamp: 200, mention: true as const };
      const ordinary = { client_id: "reader", room_id: "!room", id: "$ordinary", timestamp: 50 };
      ledger.remember(monday);
      ledger.remember(tuesday);
      ledger.remember(ordinary);

      // Timestamp guard marks only mentions at or before upToTimestamp.
      expect(ledger.markRoomMentionsRead("reader", "!room", 150)).toBe(true);
      expect(ledger.markRoomMentionsRead("reader", "!room", 150)).toBe(false);
      expect(ledger.mentions("reader")).toEqual([
        { clientId: "reader", roomId: "!room", eventId: "$monday", timestamp: 100, read: true },
        { clientId: "reader", roomId: "!room", eventId: "$tuesday", timestamp: 200 },
      ]);
      // Deduplication remains intact for read mentions.
      expect(ledger.remember(monday)).toBe(false);

      await ledger.flush();
      const restored = new DeliveredNotificationLedger(async () => saved);
      try {
        await restored.load();
        expect(restored.mentions("reader")).toEqual([
          { clientId: "reader", roomId: "!room", eventId: "$monday", timestamp: 100, read: true },
          { clientId: "reader", roomId: "!room", eventId: "$tuesday", timestamp: 200 },
        ]);
        expect(restored.remember(monday)).toBe(false);
        // Null/omitted upToTimestamp marks all remaining unread mentions in the room read.
        expect(restored.markRoomMentionsRead("reader", "!room", null)).toBe(true);
        expect(restored.markRoomMentionsRead("reader", "!room")).toBe(false);
        expect(restored.mentions("reader")).toEqual([
          { clientId: "reader", roomId: "!room", eventId: "$monday", timestamp: 100, read: true },
          { clientId: "reader", roomId: "!room", eventId: "$tuesday", timestamp: 200, read: true },
        ]);
      } finally {
        restored.dispose();
      }
    } finally {
      ledger.dispose();
    }
  });

  it("sanitizes legacy and unexpected fields on load without keeping message bodies", async () => {
    let saved: string | null = JSON.stringify([
      { client_id: "reader", room_id: "!room", id: "$legacy", timestamp: 10, mention: true, body: "secret" },
      { client_id: "reader", room_id: "!room", id: "$non-mention", timestamp: 20, mention_read: true, body: "secret2" },
    ]);
    const ledger = new DeliveredNotificationLedger(async (command, args) => {
      if (command === "set_preference") saved = (args as { value: string }).value;
      return saved;
    });
    try {
      await ledger.load();
      expect(ledger.mentions("reader")).toEqual([
        { clientId: "reader", roomId: "!room", eventId: "$legacy", timestamp: 10 },
      ]);
      expect(ledger.markRoomMentionsRead("reader", "!room")).toBe(true);
      await ledger.flush();
      expect(saved).not.toContain("secret");
      expect(JSON.parse(saved!)).toEqual([
        { id: "$legacy", client_id: "reader", room_id: "!room", timestamp: 10, mention: true, mention_read: true },
        { id: "$non-mention", client_id: "reader", room_id: "!room", timestamp: 20 },
      ]);
    } finally {
      ledger.dispose();
    }
  });

  it("keeps deliveries distinct across accounts and rooms when loading the old ledger", async () => {
    const event = { client_id: "reader", room_id: "!room", id: "$reply", timestamp: 123 };
    const invoke = vi.fn().mockResolvedValue(JSON.stringify([event]));
    const ledger = new DeliveredNotificationLedger(invoke);
    try {
      await ledger.load();
      expect(ledger.remember(event)).toBe(false);
      expect(ledger.remember({ ...event, client_id: "peer" })).toBe(true);
      expect(ledger.remember({ ...event, room_id: "!different" })).toBe(true);
      expect(ledger.remember({ ...event, client_id: "peer" })).toBe(false);
    } finally {
      ledger.dispose();
    }
  });
});
