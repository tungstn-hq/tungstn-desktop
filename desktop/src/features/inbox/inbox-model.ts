import type { InboxMention, RoomSummary, SpaceRoomFilter, SpaceSummary } from "@/core/types";
import { RoomType } from "@/core/types";
import { filterCurrentRooms } from "@/lib/room-upgrades";
import { roomUnreadKey, type UnreadState } from "@/stores/notification-store";

export type InboxFilter = "unread" | "mentions" | "direct" | "invitations" | "drafts";
export interface InboxRow {
  room: RoomSummary;
  mention?: InboxMention;
  mentionRead?: boolean;
  mentionFallback?: boolean;
  unread: number;
  highlights: number;
  context: string;
}

export function inboxRowKey(row: InboxRow): string {
  return JSON.stringify([row.room.client_id, row.room.room_id, row.mention?.eventId ?? null]);
}

export function inboxRows({ clientId, rooms, spaces, filters, unread, mentions = [], filter, includeMuted, draftRoomIds = [] }: {
  clientId: string;
  rooms: RoomSummary[];
  spaces: SpaceSummary[];
  filters: SpaceRoomFilter[];
  unread: Record<string, UnreadState>;
  mentions?: InboxMention[];
  filter: InboxFilter;
  includeMuted: boolean;
  draftRoomIds?: string[];
}): InboxRow[] {
  const contexts = new Map<string, string[]>();
  const spaceNames = new Map(spaces.filter((space) => space.client_id === clientId)
    .map((space) => [space.space_id, space.display_name]));
  for (const entry of filters) {
    if (entry.client_id !== clientId) continue;
    const name = spaceNames.get(entry.space_id);
    if (!name) continue;
    for (const roomId of entry.room_ids) contexts.set(roomId, [...(contexts.get(roomId) ?? []), name]);
  }
  const roomMentions = new Map<string, Map<string, InboxMention>>();
  if (filter === "mentions") {
    for (const mention of mentions) {
      if (mention.clientId !== clientId) continue;
      const events = roomMentions.get(mention.roomId) ?? new Map<string, InboxMention>();
      events.set(mention.eventId, mention);
      roomMentions.set(mention.roomId, events);
    }
  }
  const current = filterCurrentRooms(rooms.filter((room) => room.client_id === clientId));
  return Array.from(new Map(current.map((room) => [room.room_id, room])).values())
    .filter((room) => room.room_type === RoomType.Default || room.room_type === RoomType.VoipRoom)
    .flatMap((room): InboxRow[] => {
      const counts = unread[roomUnreadKey(clientId, room.room_id)] ?? { unread: room.unread_count, highlights: room.highlight_count };
      const context = (contexts.get(room.room_id) ?? []).join(" · ") || room.room_id;
      if (filter === "mentions") {
        if (room.membership !== "Joined" || (!includeMuted && room.push_rule === "DontNotify")) return [];
        const mentionRows: InboxRow[] = Array.from(
          roomMentions.get(room.room_id)?.values() ?? [],
          (mention): InboxRow => ({
            room,
            mention,
            mentionRead: mention.read === true || counts.highlights === 0,
            context,
            unread: 0,
            highlights: 0,
          }),
        );
        const hasUnreadMention = mentionRows.some((row) => !row.mentionRead);
        if (counts.highlights > 0 && !hasUnreadMention) {
          mentionRows.push({
            room,
            mentionRead: false,
            mentionFallback: true,
            context,
            unread: counts.unread,
            highlights: counts.highlights,
          });
        }
        return mentionRows;
      }
      if (filter === "invitations") {
        if (room.membership !== "Invited") return [];
      } else {
        if (room.membership !== "Joined") return [];
        if (filter === "direct" && !room.is_direct) return [];
        if (filter === "drafts" && !draftRoomIds.includes(room.room_id)) return [];
        if (filter !== "drafts") {
          const isMarkedUnread = room.is_marked_unread === true;
          if (!includeMuted && room.push_rule === "DontNotify") return [];
          if (!includeMuted && room.push_rule === "MentionsOnly" && counts.highlights === 0 && !isMarkedUnread) return [];
          if (counts.unread === 0 && counts.highlights === 0 && !isMarkedUnread) return [];
        }
      }
      return [{ room, ...counts, context }];
    })
    .sort(filter === "mentions" ? compareMentionRows : compareStandardRows);
}

function compareMentionRows(a: InboxRow, b: InboxRow): number {
  const readOrder = Number(a.mentionRead === true) - Number(b.mentionRead === true);
  if (readOrder !== 0) return readOrder;
  const timeA = a.mention?.timestamp ?? a.room.last_event_timestamp ?? 0;
  const timeB = b.mention?.timestamp ?? b.room.last_event_timestamp ?? 0;
  if (timeB !== timeA) return timeB - timeA;
  const tieA = a.mention?.eventId ?? a.room.room_id;
  const tieB = b.mention?.eventId ?? b.room.room_id;
  return tieA.localeCompare(tieB);
}

function compareStandardRows(a: InboxRow, b: InboxRow): number {
  return priority(a) - priority(b)
    || (b.room.last_event_timestamp ?? 0) - (a.room.last_event_timestamp ?? 0)
    || a.room.room_id.localeCompare(b.room.room_id);
}

function priority(row: InboxRow): number {
  if (row.highlights > 0) return 0;
  if (row.room.is_direct) return 1;
  return 2;
}
