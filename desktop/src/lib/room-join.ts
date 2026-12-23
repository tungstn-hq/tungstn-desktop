import type {
  RoomAccessPreview,
  RoomJoinRule,
  RoomSummary,
  SpaceSummary,
} from "@/core/types";
import { RoomType } from "@/core/types";
import { roomCanonicalAlias } from "./matrix-address";
export {
  classifyRoomJoinError,
  isRoomJoinCancelledError,
  type RoomJoinErrorCategory,
  type RoomJoinErrorDescriptor,
} from "./room-join-errors";

export type JoinAccessMode = "preview" | "join" | "knock" | "pending" | "blocked";

export type JoinPreviewKind =
  | "already-joined"
  | "invited"
  | "knock-pending"
  | "banned"
  | "blocked-invite"
  | "blocked-restricted"
  | "knockable"
  | "limited"
  | "joinable";

export type RoomAddressIncompleteHint =
  | "alias-homeserver"
  | "needs-server"
  | "incomplete-uri";

export type RoomAddressClassification =
  | { status: "empty" }
  | {
    status: "incomplete";
    canCompleteHomeserver: boolean;
    aliasLocalpart: string | null;
    hintKind: RoomAddressIncompleteHint;
  }
  | {
    status: "invalid";
    reason: "user-id" | "invalid-format";
  }
  | {
    status: "valid";
    raw: string;
    roomOrAlias: string;
    kind: "alias" | "room-id";
    serverName: string | null;
    via: string[];
  };

const SERVER_HOST_RE = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*|\[[0-9A-Fa-f:.]+\])$/;
const SERVER_NAME_RE = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?$/;
const SERVERLESS_ROOM_ID_MIN_LENGTH = 16;
const MATRIX_TO_PREFIX = "https://matrix.to/#/";
const MATRIX_URI_PREFIXES = ["matrix:r/", "matrix:roomid/"] as const;

function isValidServerName(value: string): boolean {
  if (!value || /\s/.test(value)) return false;
  if (!SERVER_NAME_RE.test(value)) return false;

  const portSeparator = value.endsWith("]") ? -1 : value.lastIndexOf(":");
  if (portSeparator !== -1 && !value.startsWith("[")) {
    const port = Number(value.slice(portSeparator + 1));
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  } else if (value.startsWith("[")) {
    const bracketEnd = value.indexOf("]");
    if (bracketEnd === -1) return false;
    const afterBracket = value.slice(bracketEnd + 1);
    if (afterBracket.startsWith(":")) {
      const port = Number(afterBracket.slice(1));
      if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
    }
  }
  return true;
}

function isIncompleteServerName(value: string): boolean {
  if (!value) return true;
  if (/\s/.test(value)) return false;
  if (isValidServerName(value)) return false;
  if (value.endsWith(":")) {
    const hostPart = value.slice(0, -1);
    return hostPart.length > 0 && SERVER_HOST_RE.test(hostPart);
  }
  if (value.startsWith("[") && !value.includes("]")) {
    return /^\[[0-9A-Fa-f:.]*$/.test(value);
  }
  if (value.includes(":")) {
    return false;
  }

  const labels = value.split(".");
  for (let index = 0; index < labels.length; index += 1) {
    const label = labels[index] ?? "";
    const isLast = index === labels.length - 1;
    if (isLast) {
      if (label === "") return index > 0;
      return /^[A-Za-z0-9][A-Za-z0-9-]*$/.test(label);
    }
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(label)) {
      return false;
    }
  }
  return false;
}

function safeDecodeURIComponent(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function parseViaQuery(
  query: string,
  options: { allowAction: boolean },
):
  | { status: "valid"; via: string[] }
  | { status: "incomplete" }
  | { status: "invalid" } {
  if (query.length === 0) return { status: "incomplete" };
  if (query.endsWith("&")) return { status: "incomplete" };

  const via: string[] = [];
  const pairs = query.split("&");

  for (let index = 0; index < pairs.length; index += 1) {
    const pair = pairs[index] ?? "";
    const isLast = index === pairs.length - 1;
    const eqIndex = pair.indexOf("=");
    if (eqIndex === -1) {
      if (isLast && ("via".startsWith(pair) || (options.allowAction && "action".startsWith(pair)))) {
        return { status: "incomplete" };
      }
      return { status: "invalid" };
    }

    const key = pair.slice(0, eqIndex);
    const rawValue = pair.slice(eqIndex + 1);
    if (key === "via") {
      const decoded = safeDecodeURIComponent(rawValue.replace(/\+/g, " "));
      if (decoded === null) return { status: "invalid" };
      if (!decoded) return isLast ? { status: "incomplete" } : { status: "invalid" };
      if (isValidServerName(decoded)) {
        if (!via.includes(decoded)) via.push(decoded);
        continue;
      }
      if (isLast && isIncompleteServerName(decoded)) {
        return { status: "incomplete" };
      }
      return { status: "invalid" };
    }
    if (options.allowAction && key === "action") {
      if (!rawValue) return isLast ? { status: "incomplete" } : { status: "invalid" };
      continue;
    }
    return { status: "invalid" };
  }

  return { status: "valid", via };
}

function classifyRoomOrAliasIdentifier(
  raw: string,
  identifier: string,
  via: string[],
  hasExplicitQuery: boolean,
  queryStatus: "none" | "valid" | "incomplete" | "invalid",
): RoomAddressClassification {
  if (queryStatus === "invalid") {
    return { status: "invalid", reason: "invalid-format" };
  }

  if (identifier.startsWith("@")) {
    return { status: "invalid", reason: "user-id" };
  }

  if (identifier.startsWith("#")) {
    if (/\s/.test(identifier)) {
      return { status: "invalid", reason: "invalid-format" };
    }
    const body = identifier.slice(1);
    const colonIndex = body.indexOf(":");
    if (colonIndex === -1) {
      if (hasExplicitQuery) {
        return { status: "invalid", reason: "invalid-format" };
      }
      const hasLocalpart = body.length > 0 && !body.includes("?") && !body.includes("/");
      return {
        status: "incomplete",
        canCompleteHomeserver: hasLocalpart,
        aliasLocalpart: hasLocalpart ? body : null,
        hintKind: hasLocalpart ? "alias-homeserver" : "needs-server",
      };
    }

    const serverPart = body.slice(colonIndex + 1);
    if (!serverPart || isIncompleteServerName(serverPart)) {
      return {
        status: "incomplete",
        canCompleteHomeserver: false,
        aliasLocalpart: body.slice(0, colonIndex) || null,
        hintKind: "needs-server",
      };
    }

    if (!isValidServerName(serverPart)) {
      return { status: "invalid", reason: "invalid-format" };
    }

    if (queryStatus === "incomplete") {
      return {
        status: "incomplete",
        canCompleteHomeserver: false,
        aliasLocalpart: null,
        hintKind: "needs-server",
      };
    }

    return {
      status: "valid",
      raw,
      roomOrAlias: identifier,
      kind: "alias",
      serverName: serverPart,
      via,
    };
  }

  if (identifier.startsWith("!")) {
    if (/\s/.test(identifier)) {
      return { status: "invalid", reason: "invalid-format" };
    }
    const body = identifier.slice(1);
    if (!body) {
      return {
        status: "incomplete",
        canCompleteHomeserver: false,
        aliasLocalpart: null,
        hintKind: "needs-server",
      };
    }

    const colonIndex = body.indexOf(":");
    if (colonIndex === -1) {
      if (queryStatus === "incomplete") {
        return {
          status: "incomplete",
          canCompleteHomeserver: false,
          aliasLocalpart: null,
          hintKind: "needs-server",
        };
      }
      if (via.length > 0 || body.length >= SERVERLESS_ROOM_ID_MIN_LENGTH) {
        return {
          status: "valid",
          raw,
          roomOrAlias: identifier,
          kind: "room-id",
          serverName: via[0] ?? null,
          via,
        };
      }
      return {
        status: "incomplete",
        canCompleteHomeserver: false,
        aliasLocalpart: null,
        hintKind: "needs-server",
      };
    }

    const localPart = body.slice(0, colonIndex);
    const serverPart = body.slice(colonIndex + 1);
    if (!localPart) {
      return { status: "invalid", reason: "invalid-format" };
    }
    if (!serverPart || isIncompleteServerName(serverPart)) {
      return {
        status: "incomplete",
        canCompleteHomeserver: false,
        aliasLocalpart: null,
        hintKind: "needs-server",
      };
    }
    if (!isValidServerName(serverPart)) {
      return { status: "invalid", reason: "invalid-format" };
    }
    if (queryStatus === "incomplete") {
      return {
        status: "incomplete",
        canCompleteHomeserver: false,
        aliasLocalpart: null,
        hintKind: "needs-server",
      };
    }

    return {
      status: "valid",
      raw,
      roomOrAlias: identifier,
      kind: "room-id",
      serverName: via[0] ?? serverPart,
      via,
    };
  }

  return { status: "invalid", reason: "invalid-format" };
}

function classifyMatrixToUri(raw: string): RoomAddressClassification | null {
  if (raw.length >= 1 && MATRIX_TO_PREFIX.startsWith(raw)) {
    return {
      status: "incomplete",
      canCompleteHomeserver: false,
      aliasLocalpart: null,
      hintKind: "incomplete-uri",
    };
  }

  if (!raw.startsWith(MATRIX_TO_PREFIX)) {
    const lower = raw.toLowerCase();
    if (lower.startsWith("http://matrix.to") || lower.startsWith("https://matrix.to")) {
      return { status: "invalid", reason: "invalid-format" };
    }
    return null;
  }

  const fragment = raw.slice(MATRIX_TO_PREFIX.length);
  if (!fragment) {
    return {
      status: "incomplete",
      canCompleteHomeserver: false,
      aliasLocalpart: null,
      hintKind: "incomplete-uri",
    };
  }

  const questionIndex = fragment.indexOf("?");
  const rawPath = questionIndex === -1 ? fragment : fragment.slice(0, questionIndex);
  const rawQuery = questionIndex === -1 ? null : fragment.slice(questionIndex + 1);

  const queryResult = rawQuery === null
    ? { status: "none" as const, via: [] as string[] }
    : parseViaQuery(rawQuery, { allowAction: false });
  if (queryResult.status === "invalid") {
    return { status: "invalid", reason: "invalid-format" };
  }

  // Match ruma MatrixToUri::parse, which strips a trailing slash on the path.
  const normalizedPath = rawPath.endsWith("/") ? rawPath.slice(0, -1) : rawPath;
  const segments = normalizedPath.split("/");
  const encodedIdentifier = segments[0] ?? "";
  if (!encodedIdentifier) {
    return {
      status: "incomplete",
      canCompleteHomeserver: false,
      aliasLocalpart: null,
      hintKind: "incomplete-uri",
    };
  }

  if (segments.length > 2) {
    return { status: "invalid", reason: "invalid-format" };
  }
  if (segments.length === 2) {
    const encodedEvent = segments[1] ?? "";
    if (!encodedEvent) {
      return {
        status: "incomplete",
        canCompleteHomeserver: false,
        aliasLocalpart: null,
        hintKind: "incomplete-uri",
      };
    }
    const decodedEvent = safeDecodeURIComponent(encodedEvent);
    if (!decodedEvent || !decodedEvent.startsWith("$") || decodedEvent.length < 2) {
      return { status: "invalid", reason: "invalid-format" };
    }
  }

  const decodedIdentifier = safeDecodeURIComponent(encodedIdentifier);
  if (!decodedIdentifier) {
    return { status: "invalid", reason: "invalid-format" };
  }

  const result = classifyRoomOrAliasIdentifier(
    raw,
    decodedIdentifier,
    queryResult.status === "valid" ? queryResult.via : [],
    rawQuery !== null,
    queryResult.status,
  );

  if (result.status === "incomplete") {
    return {
      ...result,
      canCompleteHomeserver: false,
      hintKind: "incomplete-uri",
    };
  }
  return result;
}

function classifyMatrixUri(raw: string): RoomAddressClassification | null {
  const lower = raw.toLowerCase();
  if (
    lower.length >= 1
    && MATRIX_URI_PREFIXES.some((prefix) => prefix.startsWith(lower))
  ) {
    return {
      status: "incomplete",
      canCompleteHomeserver: false,
      aliasLocalpart: null,
      hintKind: "incomplete-uri",
    };
  }

  if (!lower.startsWith("matrix:")) return null;

  const rest = raw.slice("matrix:".length);
  const questionIndex = rest.indexOf("?");
  const rawPath = questionIndex === -1 ? rest : rest.slice(0, questionIndex);
  const rawQuery = questionIndex === -1 ? null : rest.slice(questionIndex + 1);

  const queryResult = rawQuery === null
    ? { status: "none" as const, via: [] as string[] }
    : parseViaQuery(rawQuery, { allowAction: true });
  if (queryResult.status === "invalid") {
    return { status: "invalid", reason: "invalid-format" };
  }

  const segments = rawPath.split("/");
  const kindSegment = segments[0] ?? "";
  if (kindSegment === "u") {
    return { status: "invalid", reason: "user-id" };
  }
  if (kindSegment !== "r" && kindSegment !== "roomid") {
    return { status: "invalid", reason: "invalid-format" };
  }

  const encodedTarget = segments[1] ?? "";
  if (!encodedTarget) {
    return {
      status: "incomplete",
      canCompleteHomeserver: false,
      aliasLocalpart: null,
      hintKind: "incomplete-uri",
    };
  }

  if (segments.length > 2) {
    if (segments.length !== 4 || segments[2] !== "e") {
      if (segments.length === 3 && (segments[2] === "" || segments[2] === "e")) {
        return {
          status: "incomplete",
          canCompleteHomeserver: false,
          aliasLocalpart: null,
          hintKind: "incomplete-uri",
        };
      }
      return { status: "invalid", reason: "invalid-format" };
    }
    const decodedEvent = safeDecodeURIComponent(segments[3] ?? "");
    if (!decodedEvent) {
      return {
        status: "incomplete",
        canCompleteHomeserver: false,
        aliasLocalpart: null,
        hintKind: "incomplete-uri",
      };
    }
  }

  const decodedTarget = safeDecodeURIComponent(encodedTarget);
  if (!decodedTarget) {
    return { status: "invalid", reason: "invalid-format" };
  }

  // Match ruma MatrixId::parse_with_type, which always prepends the sigil.
  const sigil = kindSegment === "r" ? "#" : "!";
  const normalizedIdentifier = `${sigil}${decodedTarget}`;

  const result = classifyRoomOrAliasIdentifier(
    raw,
    normalizedIdentifier,
    queryResult.status === "valid" ? queryResult.via : [],
    rawQuery !== null,
    queryResult.status,
  );

  if (result.status === "incomplete") {
    return {
      ...result,
      canCompleteHomeserver: false,
      hintKind: "incomplete-uri",
    };
  }
  return result;
}

export function classifyRoomAddress(value: string): RoomAddressClassification {
  const trimmed = value.trim();
  if (!trimmed) return { status: "empty" };
  if (/\s/.test(trimmed)) return { status: "invalid", reason: "invalid-format" };

  const matrixToResult = classifyMatrixToUri(trimmed);
  if (matrixToResult) return matrixToResult;

  const matrixUriResult = classifyMatrixUri(trimmed);
  if (matrixUriResult) return matrixUriResult;

  const questionIndex = trimmed.indexOf("?");
  const rawIdentifier = questionIndex === -1 ? trimmed : trimmed.slice(0, questionIndex);
  const rawQuery = questionIndex === -1 ? null : trimmed.slice(questionIndex + 1);
  const queryResult = rawQuery === null
    ? { status: "none" as const, via: [] as string[] }
    : parseViaQuery(rawQuery, { allowAction: false });

  return classifyRoomOrAliasIdentifier(
    trimmed,
    rawIdentifier,
    queryResult.status === "valid" ? queryResult.via : [],
    rawQuery !== null,
    queryResult.status,
  );
}

export function extractRoomAddressServerName(value: string): string | null {
  const classified = classifyRoomAddress(value);
  return classified.status === "valid" ? classified.serverName : null;
}

export function isKnockJoinRule(joinRule: RoomJoinRule): boolean {
  return joinRule === "Knock" || joinRule === "KnockRestricted";
}

export function hasLimitedAccessPreview(preview: RoomAccessPreview): boolean {
  return preview.membership === "Unknown"
    && preview.join_rule === "Unknown"
    && preview.join_rule_raw === null;
}

export function getJoinAccessMode(preview: RoomAccessPreview | null): JoinAccessMode {
  if (!preview) return "preview";
  if (preview.membership === "Joined" || preview.membership === "Invited") return "join";
  if (preview.membership === "Knocked") return "pending";
  if (preview.membership === "Banned") return "blocked";
  if (preview.join_rule === "Restricted" && !preview.can_join_restricted) return "blocked";
  if (preview.join_rule === "Invite" || preview.join_rule === "Private") return "blocked";
  if (isKnockJoinRule(preview.join_rule) && !preview.can_join_restricted) return "knock";
  return "join";
}

export function classifyJoinPreview(preview: RoomAccessPreview): JoinPreviewKind {
  if (preview.membership === "Joined") return "already-joined";
  if (preview.membership === "Invited") return "invited";
  if (preview.membership === "Knocked") return "knock-pending";
  if (preview.membership === "Banned") return "banned";
  if (preview.join_rule === "Restricted" && !preview.can_join_restricted) {
    return "blocked-restricted";
  }
  if (preview.join_rule === "Invite" || preview.join_rule === "Private") {
    return "blocked-invite";
  }
  if (isKnockJoinRule(preview.join_rule) && !preview.can_join_restricted) {
    return "knockable";
  }
  if (
    preview.join_rule === "Unknown"
    && preview.member_count === 0
    && !preview.display_name?.trim()
  ) {
    return "limited";
  }
  return "joinable";
}

export function resolveJoinTargetDisplayName(
  address: string,
  preview?: RoomAccessPreview | null,
  roomId?: string | null,
): string {
  const previewName = preview?.display_name?.trim();
  if (previewName) return previewName;

  const classified = classifyRoomAddress(address);
  if (classified.status === "valid") return classified.roomOrAlias;

  return address.trim() || roomId || "";
}

export function findLocalRoomAccessPreview(
  clientId: string,
  rawAddress: string,
  classification: RoomAddressClassification,
  rooms: readonly RoomSummary[],
  spaces: readonly SpaceSummary[],
): RoomAccessPreview | null {
  if (classification.status !== "valid") return null;

  const target = classification.roomOrAlias;

  const matchedSpace = spaces.find((space) => {
    if (space.client_id !== clientId) return false;
    if (classification.kind === "room-id") {
      return space.space_id === target;
    }
    const alias = roomCanonicalAlias(space);
    return alias !== null && alias === target;
  });

  if (matchedSpace) {
    return {
      client_id: matchedSpace.client_id,
      room_id: matchedSpace.space_id,
      address: rawAddress,
      display_name: matchedSpace.display_name,
      avatar_url: matchedSpace.avatar_url,
      topic: matchedSpace.topic,
      room_type: RoomType.Space,
      is_direct: false,
      member_count: 0,
      membership: matchedSpace.membership,
      join_rule: "Unknown",
      join_rule_raw: null,
      allowed_room_ids: [],
      can_join_restricted: false,
    };
  }

  const matchedRoom = rooms.find((room) => {
    if (room.client_id !== clientId) return false;
    if (classification.kind === "room-id") {
      return room.room_id === target;
    }
    const alias = roomCanonicalAlias(room);
    return alias !== null && alias === target;
  });

  if (matchedRoom) {
    return {
      client_id: matchedRoom.client_id,
      room_id: matchedRoom.room_id,
      address: rawAddress,
      display_name: matchedRoom.display_name,
      avatar_url: matchedRoom.avatar_url,
      topic: matchedRoom.topic,
      room_type: matchedRoom.room_type,
      is_direct: matchedRoom.is_direct,
      member_count: matchedRoom.member_count,
      membership: matchedRoom.membership,
      join_rule: "Unknown",
      join_rule_raw: null,
      allowed_room_ids: [],
      can_join_restricted: false,
    };
  }

  return null;
}
