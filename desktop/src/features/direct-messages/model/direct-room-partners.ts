import { useEffect, useState } from "react";
import { getRoomMembers } from "@/core/bridge/rooms";
import type { MemberInfo, RoomSummary } from "@/core/types";
import { preloadAvatar } from "@/shared/avatar-cache";

export type DirectPartnerRoom = Pick<RoomSummary, "client_id" | "room_id">;

const DIRECT_PARTNER_CACHE_SEPARATOR = "\u0000";
const directPartnerCache = new Map<string, MemberInfo | null>();
const directPartnerRequests = new Map<string, Promise<MemberInfo | null>>();
const directPartnerListeners = new Set<() => void>();

function notifyDirectPartnerListeners(): void {
  for (const listener of directPartnerListeners) {
    listener();
  }
}

export function directRoomPartnerKey(room: DirectPartnerRoom): string {
  return `${room.client_id}:${room.room_id}`;
}

function directRoomPartnerCacheKey(room: DirectPartnerRoom, currentUserId: string): string {
  return `${currentUserId}${DIRECT_PARTNER_CACHE_SEPARATOR}${directRoomPartnerKey(room)}`;
}

function rememberDirectPartner(
  cacheKey: string,
  partner: MemberInfo | null,
  clientId?: string | null,
): MemberInfo | null {
  const hadPrevious = directPartnerCache.has(cacheKey);
  const previous = directPartnerCache.get(cacheKey);
  directPartnerCache.set(cacheKey, partner);
  if (partner?.avatar_url) preloadAvatar(partner.avatar_url, { clientId, size: "md" });
  if (!hadPrevious || previous !== partner) {
    notifyDirectPartnerListeners();
  }
  return partner;
}

export function selectDirectRoomPartner(
  members: MemberInfo[] | null | undefined,
  currentUserId: string,
): MemberInfo | null {
  return members?.find((member) => member.user_id !== currentUserId) ?? null;
}

function cachedPartnersForRooms(
  rooms: DirectPartnerRoom[],
  currentUserId: string | null | undefined,
  partnersByCacheKey: Record<string, MemberInfo | null> = {},
): Record<string, MemberInfo | null> {
  if (!currentUserId) return {};

  const partnersByRoomKey: Record<string, MemberInfo | null> = {};
  for (const room of rooms) {
    const roomKey = directRoomPartnerKey(room);
    const cacheKey = directRoomPartnerCacheKey(room, currentUserId);
    if (cacheKey in partnersByCacheKey) {
      partnersByRoomKey[roomKey] = partnersByCacheKey[cacheKey] ?? null;
    } else if (directPartnerCache.has(cacheKey)) {
      partnersByRoomKey[roomKey] = directPartnerCache.get(cacheKey) ?? null;
    }
  }
  return partnersByRoomKey;
}

function cachedPartnerStateForRooms(
  rooms: DirectPartnerRoom[],
  currentUserId: string | null | undefined,
): Record<string, MemberInfo | null> {
  if (!currentUserId) return {};

  const partnersByCacheKey: Record<string, MemberInfo | null> = {};
  for (const room of rooms) {
    const cacheKey = directRoomPartnerCacheKey(room, currentUserId);
    if (directPartnerCache.has(cacheKey)) {
      partnersByCacheKey[cacheKey] = directPartnerCache.get(cacheKey) ?? null;
    }
  }
  return partnersByCacheKey;
}

function loadDirectPartner(room: DirectPartnerRoom, currentUserId: string): Promise<MemberInfo | null> {
  const cacheKey = directRoomPartnerCacheKey(room, currentUserId);
  if (directPartnerCache.has(cacheKey)) {
    return Promise.resolve(rememberDirectPartner(cacheKey, directPartnerCache.get(cacheKey) ?? null, room.client_id));
  }

  const pendingRequest = directPartnerRequests.get(cacheKey);
  if (pendingRequest) return pendingRequest;

  const request = getRoomMembers(room.client_id, room.room_id)
    .catch(() => null)
    .then((members) => {
      const partner = selectDirectRoomPartner(members, currentUserId);
      rememberDirectPartner(cacheKey, partner, room.client_id);
      directPartnerRequests.delete(cacheKey);
      return partner;
    });
  directPartnerRequests.set(cacheKey, request);
  return request;
}

export function clearDirectRoomPartnerCache(): void {
  const hadEntries = directPartnerCache.size > 0;
  directPartnerCache.clear();
  directPartnerRequests.clear();
  if (hadEntries) notifyDirectPartnerListeners();
}

export function useDirectRoomPartners(
  rooms: DirectPartnerRoom[],
  currentUserId: string | null | undefined,
): Record<string, MemberInfo | null> {
  const [partnersByCacheKey, setPartnersByCacheKey] = useState<Record<string, MemberInfo | null>>(
    () => cachedPartnerStateForRooms(rooms, currentUserId),
  );

  useEffect(() => {
    const syncCachedPartners = () => {
      const nextCached = cachedPartnerStateForRooms(rooms, currentUserId);
      setPartnersByCacheKey((state) => {
        const nextKeys = Object.keys(nextCached);
        const stateKeys = Object.keys(state);
        if (
          nextKeys.length === stateKeys.length
          && nextKeys.every((key) => key in state && state[key] === nextCached[key])
        ) {
          return state;
        }
        return nextCached;
      });
    };

    syncCachedPartners();
    directPartnerListeners.add(syncCachedPartners);
    return () => {
      directPartnerListeners.delete(syncCachedPartners);
    };
  }, [currentUserId, rooms]);

  useEffect(() => {
    if (!currentUserId) return;

    let cancelled = false;
    const missingRooms = rooms.filter((room) => {
      const cacheKey = directRoomPartnerCacheKey(room, currentUserId);
      return !(cacheKey in partnersByCacheKey) && !directPartnerCache.has(cacheKey);
    });
    if (missingRooms.length === 0) return;

    const loadPartners = async () => {
      const entries = await Promise.all(
        missingRooms.map(async (room) => {
          return [
            directRoomPartnerCacheKey(room, currentUserId),
            await loadDirectPartner(room, currentUserId),
          ] as const;
        }),
      );

      if (cancelled) return;
      setPartnersByCacheKey((state) => ({
        ...state,
        ...Object.fromEntries(entries),
      }));
    };

    void loadPartners();
    return () => {
      cancelled = true;
    };
  }, [currentUserId, partnersByCacheKey, rooms]);

  return cachedPartnersForRooms(rooms, currentUserId, partnersByCacheKey);
}
