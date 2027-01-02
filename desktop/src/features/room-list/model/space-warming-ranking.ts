import type { WarmingCandidate, WarmingCandidateKind } from "@/core/bridge/rooms";
import { RoomType, type RoomSummary } from "@/core/types";
import { roomUnreadKey } from "@/stores/notification-store";

export const MAX_SPACE_WARMING_CANDIDATES = 12;
export const SPACE_WARMING_VIEWPORT_RANK_LIMIT = 12;
export const SPACE_WARMING_RECENT_24H_MS = 24 * 60 * 60 * 1000;
export const SPACE_WARMING_RECENT_7D_MS = 7 * 24 * 60 * 60 * 1000;
export const SPACE_WARMING_DORMANT_30D_MS = 30 * 24 * 60 * 60 * 1000;

export const SCORE_NAVIGATION_MEMORY = 300;
export const SCORE_SESSION_VISIT_BASE = 300;
export const SCORE_SESSION_VISIT_DECAY = 40;
export const SCORE_SESSION_VISIT_FLOOR = 60;
export const SCORE_HIGHLIGHT = 220;
export const SCORE_UNMUTED_UNREAD = 130;
export const SCORE_VIEWPORT_BASE = 100;
export const SCORE_VIEWPORT_DECAY = 8;
export const SCORE_FRESH_24H = 40;
export const SCORE_FRESH_7D = 15;
export const SCORE_DORMANT_OR_MUTED_PENALTY = -200;

export interface SpaceWarmingCollapsedSections {
  roomsOpen: boolean;
  voiceOpen: boolean;
}

export interface SpaceWarmingNotificationCounts {
  unread: number;
  highlights: number;
}

export interface RankSpaceWarmingCandidatesInput {
  rooms: readonly RoomSummary[];
  activeRoomId: string | null;
  scopeKey: string;
  rememberedRoomId?: string | null;
  lastRoomByScope?: Readonly<Record<string, string>>;
  warmTimelineRoomKeys: ReadonlySet<string>;
  sessionVisitedRoomIds: readonly string[];
  collapsedSections: SpaceWarmingCollapsedSections;
  notificationCounts?: Readonly<Record<string, SpaceWarmingNotificationCounts | undefined>>;
  nowMs: number;
}

interface RankedCandidateEntry {
  candidate: WarmingCandidate;
  sidebarRank: number;
}

function resolveRememberedRoomId(
  scopeKey: string,
  rooms: readonly RoomSummary[],
  explicitRememberedRoomId: string | null | undefined,
  lastRoomByScope: Readonly<Record<string, string>> | undefined,
): string | null {
  if (explicitRememberedRoomId !== undefined) {
    return explicitRememberedRoomId;
  }
  if (!lastRoomByScope) return null;

  const direct = lastRoomByScope[scopeKey];
  if (direct) return direct;

  const clientId = rooms[0]?.client_id;
  if (!clientId) return null;

  const memoryScopeSuffix = scopeKey === "otherRooms" ? "other-rooms" : scopeKey;
  return lastRoomByScope[`${clientId}:${memoryScopeSuffix}`] ?? null;
}

function isRoomTypeWarmable(room: RoomSummary, isHomeMode: boolean): boolean {
  if (room.room_type !== RoomType.Default && room.room_type !== RoomType.VoipRoom) {
    return false;
  }
  if (!isHomeMode && room.is_direct) {
    return false;
  }
  return true;
}

function isSectionCollapsedForRoom(
  room: RoomSummary,
  isHomeMode: boolean,
  collapsedSections: SpaceWarmingCollapsedSections,
): boolean {
  if (isHomeMode) return false;
  if (room.room_type === RoomType.VoipRoom) {
    return !collapsedSections.voiceOpen;
  }
  return !collapsedSections.roomsOpen;
}

function candidateKindForRoom(room: RoomSummary): WarmingCandidateKind {
  return room.room_type === RoomType.VoipRoom ? "voice" : "text";
}

export function rankSpaceWarmingCandidates(
  input: RankSpaceWarmingCandidatesInput,
): WarmingCandidate[] {
  const {
    rooms,
    activeRoomId,
    scopeKey,
    rememberedRoomId: explicitRememberedRoomId,
    lastRoomByScope,
    warmTimelineRoomKeys,
    sessionVisitedRoomIds,
    collapsedSections,
    notificationCounts,
    nowMs,
  } = input;

  const isHomeMode = scopeKey === "home";
  const rememberedRoomId = resolveRememberedRoomId(
    scopeKey,
    rooms,
    explicitRememberedRoomId,
    lastRoomByScope,
  );

  const sessionVisitIndexByRoomId = new Map<string, number>();
  for (let index = 0; index < sessionVisitedRoomIds.length; index += 1) {
    const roomId = sessionVisitedRoomIds[index];
    if (roomId && !sessionVisitIndexByRoomId.has(roomId)) {
      sessionVisitIndexByRoomId.set(roomId, index);
    }
  }

  const ranked: RankedCandidateEntry[] = [];
  const seenRoomIds = new Set<string>();

  for (let sidebarRank = 0; sidebarRank < rooms.length; sidebarRank += 1) {
    const room = rooms[sidebarRank]!;
    if (seenRoomIds.has(room.room_id)) continue;
    seenRoomIds.add(room.room_id);

    if (room.room_id === activeRoomId) continue;
    if (room.membership !== "Joined") continue;
    if (Boolean(room.upgrade.successor_room_id)) continue;
    if (!isRoomTypeWarmable(room, isHomeMode)) continue;

    const timelineKey = `${room.client_id}:${room.room_id}`;
    if (warmTimelineRoomKeys.has(timelineKey) || warmTimelineRoomKeys.has(room.room_id)) {
      continue;
    }

    const counts = notificationCounts?.[roomUnreadKey(room.client_id, room.room_id)];
    const rawHighlightCount = counts ? counts.highlights : room.highlight_count;
    const isMuted = room.push_rule === "DontNotify";
    const highlightCount = isMuted ? 0 : rawHighlightCount;
    const unreadCount = counts ? counts.unread : room.unread_count;

    if (
      isSectionCollapsedForRoom(room, isHomeMode, collapsedSections)
      && highlightCount <= 0
    ) {
      continue;
    }

    const isRemembered = rememberedRoomId === room.room_id;
    const sessionVisitIndex = sessionVisitIndexByRoomId.get(room.room_id);
    const isRememberedOrVisited = isRemembered || sessionVisitIndex !== undefined;

    let score = 0;

    if (isRemembered) {
      score += SCORE_NAVIGATION_MEMORY;
    } else if (sessionVisitIndex !== undefined) {
      score += Math.max(
        SCORE_SESSION_VISIT_FLOOR,
        SCORE_SESSION_VISIT_BASE - sessionVisitIndex * SCORE_SESSION_VISIT_DECAY,
      );
    }

    if (highlightCount > 0) {
      score += SCORE_HIGHLIGHT;
    }

    if (
      !isMuted
      && (unreadCount > 0 || room.is_marked_unread === true)
    ) {
      score += SCORE_UNMUTED_UNREAD;
    }

    if (sidebarRank < SPACE_WARMING_VIEWPORT_RANK_LIMIT) {
      score += Math.max(0, SCORE_VIEWPORT_BASE - sidebarRank * SCORE_VIEWPORT_DECAY);
    }

    if (room.last_event_timestamp !== null) {
      const ageMs = nowMs - room.last_event_timestamp;
      if (ageMs < SPACE_WARMING_RECENT_24H_MS) {
        score += SCORE_FRESH_24H;
      } else if (ageMs < SPACE_WARMING_RECENT_7D_MS) {
        score += SCORE_FRESH_7D;
      }
    }

    const isUnvisitedMuted = room.push_rule === "DontNotify" && !isRememberedOrVisited;
    const isDormant =
      room.last_event_timestamp !== null
      && nowMs - room.last_event_timestamp > SPACE_WARMING_DORMANT_30D_MS;

    if (isUnvisitedMuted || isDormant) {
      score += SCORE_DORMANT_OR_MUTED_PENALTY;
    }

    ranked.push({
      candidate: {
        kind: candidateKindForRoom(room),
        lastEventTs: room.last_event_timestamp,
        memberCount: room.member_count,
        roomId: room.room_id,
        score,
      },
      sidebarRank,
    });
  }

  ranked.sort((a, b) => {
    if (b.candidate.score !== a.candidate.score) {
      return b.candidate.score - a.candidate.score;
    }
    const tsDelta = (b.candidate.lastEventTs ?? 0) - (a.candidate.lastEventTs ?? 0);
    if (tsDelta !== 0) {
      return tsDelta;
    }
    return a.sidebarRank - b.sidebarRank;
  });

  return ranked.slice(0, MAX_SPACE_WARMING_CANDIDATES).map((entry) => entry.candidate);
}
