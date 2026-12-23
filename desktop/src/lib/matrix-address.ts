import type { RoomSummary, SpaceSummary } from "@/core/types";

export function homeserverFromClientId(clientId: string): string | null {
  const trimmed = clientId.trim();
  if (!trimmed) return null;

  const colonIndex = trimmed.indexOf(":");
  if (trimmed.startsWith("@") && colonIndex !== -1) {
    return trimmed.slice(colonIndex + 1) || null;
  }

  const atIndex = trimmed.lastIndexOf("@");
  if (atIndex !== -1 && atIndex < trimmed.length - 1) {
    return trimmed.slice(atIndex + 1) || null;
  }

  return null;
}

export function roomAddressWithHomeserver(roomId: string, clientId: string): string {
  const trimmedRoomId = roomId.trim();
  if (!trimmedRoomId || trimmedRoomId.startsWith("!")) return trimmedRoomId;
  if (trimmedRoomId.includes(":")) return trimmedRoomId;

  const homeserver = homeserverFromClientId(clientId);
  return homeserver ? `${trimmedRoomId}:${homeserver}` : trimmedRoomId;
}

export function spaceAddress(space: SpaceSummary): string {
  return space.permalink ?? roomAddressWithHomeserver(space.space_id, space.client_id);
}

export function roomAddress(room: RoomSummary): string {
  return room.permalink ?? roomAddressWithHomeserver(room.room_id, room.client_id);
}

export function roomCanonicalAlias(room: Pick<RoomSummary, "permalink">): string | null {
  const permalink = room.permalink?.trim();
  if (!permalink) return null;
  const hashIndex = permalink.indexOf("#/");
  if (hashIndex === -1) return null;
  const rawTarget = permalink.slice(hashIndex + 2).split(/[/?]/, 1)[0];
  if (!rawTarget) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawTarget);
  } catch {
    return null;
  }
  return decoded.startsWith("#") && decoded.includes(":") ? decoded : null;
}
