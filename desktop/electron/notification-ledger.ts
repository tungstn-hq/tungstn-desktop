import type { InboxMention } from "./preload-api";
import type { CoreCommandId } from "./core-command-ids";

export interface DeliveredNotificationLedgerEntry {
  id: string;
  client_id: string;
  room_id: string;
  timestamp: number;
  mention?: true;
  mention_read?: true;
}

type SidecarInvoke = (command: CoreCommandId, args: unknown) => Promise<unknown>;

const DELIVERED_DEDUPE_LIMIT = 500;
const DELIVERED_NOTIFICATION_LEDGER_KEY = "notifications.delivered_ledger";

function isDeliveredNotificationLedgerEntry(
  value: unknown,
): value is DeliveredNotificationLedgerEntry {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { id?: unknown }).id === "string" &&
    typeof (value as { client_id?: unknown }).client_id === "string" &&
    typeof (value as { room_id?: unknown }).room_id === "string" &&
    typeof (value as { timestamp?: unknown }).timestamp === "number" &&
    Number.isFinite((value as { timestamp: number }).timestamp)
  );
}

function normalizeLedgerEntry(
  value: unknown,
): DeliveredNotificationLedgerEntry | null {
  if (!isDeliveredNotificationLedgerEntry(value)) return null;
  const entry: DeliveredNotificationLedgerEntry = {
    id: value.id,
    client_id: value.client_id,
    room_id: value.room_id,
    timestamp: value.timestamp,
  };
  if (value.mention === true) {
    entry.mention = true;
    if (value.mention_read === true) {
      entry.mention_read = true;
    }
  }
  return entry;
}

function eventKey(entry: DeliveredNotificationLedgerEntry): string {
  return JSON.stringify([entry.client_id, entry.room_id, entry.id]);
}

export class DeliveredNotificationLedger {
  private readonly deliveredEventIds = new Map<string, DeliveredNotificationLedgerEntry>();
  private persistTimer: NodeJS.Timeout | null = null;
  private persistTail = Promise.resolve();
  hydrated = false;

  constructor(private readonly sidecarInvoke: SidecarInvoke) {}

  async load(): Promise<void> {
    this.hydrated = false;
    await this.flush();
    this.deliveredEventIds.clear();
    try {
      const raw = await this.sidecarInvoke("get_preference", {
        key: DELIVERED_NOTIFICATION_LEDGER_KEY,
      });
      if (typeof raw !== "string" || raw.trim().length === 0) return;

      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        console.warn("[notifications] Ignoring invalid delivered-notification ledger JSON");
        return;
      }
      if (!Array.isArray(parsed)) return;
      for (const item of parsed) {
        const entry = normalizeLedgerEntry(item);
        if (entry) {
          this.deliveredEventIds.set(eventKey(entry), entry);
        }
      }
      this.normalize();
    } catch (error) {
      console.warn("[notifications] Failed to load delivered-notification ledger:", error);
    } finally {
      this.hydrated = true;
    }
  }

  dispose(): void {
    if (!this.persistTimer) return;
    clearTimeout(this.persistTimer);
    this.persistTimer = null;
  }

  mentions(clientId: string): InboxMention[] {
    return [...this.deliveredEventIds.values()]
      .filter((entry) => entry.client_id === clientId && entry.mention === true)
      .map((entry) => ({
        clientId,
        roomId: entry.room_id,
        eventId: entry.id,
        timestamp: entry.timestamp,
        ...(entry.mention_read === true ? { read: true } : {}),
      }));
  }

  markRoomMentionsRead(
    clientId: string,
    roomId: string,
    upToTimestamp?: number | null,
  ): boolean {
    let changed = false;
    for (const entry of this.deliveredEventIds.values()) {
      if (
        entry.client_id !== clientId
        || entry.room_id !== roomId
        || entry.mention !== true
        || entry.mention_read === true
      ) {
        continue;
      }
      if (
        typeof upToTimestamp === "number"
        && Number.isFinite(upToTimestamp)
        && entry.timestamp > upToTimestamp
      ) {
        continue;
      }
      entry.mention_read = true;
      changed = true;
    }
    if (changed) this.schedulePersist();
    return changed;
  }

  forget(clientId: string, roomId?: string): void {
    let changed = false;
    for (const [key, entry] of this.deliveredEventIds) {
      if (entry.client_id === clientId && (roomId === undefined || entry.room_id === roomId)) {
        this.deliveredEventIds.delete(key);
        changed = true;
      }
    }
    if (changed) this.schedulePersist();
  }

  remember(entry: DeliveredNotificationLedgerEntry): boolean {
    const key = eventKey(entry);
    if (this.deliveredEventIds.has(key)) return false;
    this.deliveredEventIds.set(key, entry);
    this.normalize();
    this.schedulePersist();
    return true;
  }

  private normalize(): void {
    if (this.deliveredEventIds.size <= DELIVERED_DEDUPE_LIMIT) return;
    const ordered = [...this.deliveredEventIds.values()].sort(
      (a, b) => a.timestamp - b.timestamp,
    );
    for (let i = 0; i < ordered.length - DELIVERED_DEDUPE_LIMIT; i += 1) {
      const entry = ordered[i];
      if (!entry) continue;
      this.deliveredEventIds.delete(eventKey(entry));
    }
  }

  flush(strict = false): Promise<void> {
    if (this.persistTimer || this.persistFailed) {
      this.dispose();
      const value = JSON.stringify([...this.deliveredEventIds.values()]);
      this.persistTail = this.persistTail.then(async () => {
        try {
          await this.sidecarInvoke("set_preference", { key: DELIVERED_NOTIFICATION_LEDGER_KEY, value });
          this.persistFailed = false;
        } catch (error) {
          this.persistFailed = true;
          console.warn("[notifications] Failed to persist delivered-notification ledger:", error);
        }
      });
    }
    return this.persistTail.then(() => {
      if (strict && this.persistFailed) throw new Error("Notification ledger could not be saved");
    });
  }
  private persistFailed = false;

  private schedulePersist(): void {
    if (!this.persistTimer) this.persistTimer = setTimeout(() => { void this.flush(); }, 400);
  }
}
