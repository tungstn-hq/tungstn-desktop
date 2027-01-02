import { useEffect, useRef, useState } from "react";
import { setWarmingContext, type WarmingCandidate } from "@/core/bridge/rooms";
import { RoomType, type RoomSummary } from "@/core/types";
import { fetchRoomPermissions, getCachedRoomPermissions } from "@/features/permissions";
import {
  hasCachedRoomPowerLevelTagsMeta,
  warmRoomPowerLevelTagsMeta,
} from "@/features/room-members";
import { getWarmTimelineSnapshot } from "@/features/timeline";
import {
  buildRoomUpgradeIndex,
  collectKnownSpaceRoomIds,
  filterCurrentRooms,
  resolveSpaceFilterRoomIds,
} from "@/lib/room-upgrades";
import { preloadAvatar } from "@/shared/avatar-cache";
import { roomEmoticonKey, useEmoticonPacksStore } from "@/shared/emoticon-packs-store";
import { useClientStore } from "@/stores/client-store";
import { useClientSyncStatusStore } from "@/stores/client-sync-status-store";
import { useNavigationMemoryStore } from "@/stores/navigation-memory-store";
import { useNotificationStore } from "@/stores/notification-store";
import {
  EMPTY_ORDER,
  HOME_ORDER_KEY,
  OTHER_ROOMS_ORDER_KEY,
  useRoomOrderStore,
} from "@/stores/room-order-store";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";
import { workspaceGeneration } from "@/stores/workspace-generation";
import { isVisibleRoom, sortWithCache } from "../components/room-list-sections";
import { useRoomListSectionsStore } from "../components/room-list-sections/room-list-body";
import { rankSpaceWarmingCandidates } from "./space-warming-ranking";

export const SPACE_WARMING_STARTUP_IDLE_MS = 1_500;
export const SPACE_WARMING_SWITCH_DEBOUNCE_MS = 200;
export const MAX_SPACE_WARMING_AVATAR_PRELOADS = 24;
export const MAX_TIER3_HYDRATED_TEXT_ROOMS = 3;

let latestContextGeneration = -1;
let contextSeqCounter = 0;

function nextWarmingContextSeq(generation: number): number {
  latestContextGeneration = generation;
  contextSeqCounter += 1;
  return contextSeqCounter;
}

function isLatestWarmingContextSeq(generation: number, seq: number): boolean {
  return latestContextGeneration === generation && contextSeqCounter === seq;
}

export function resetSpaceWarmingContextSeq(): void {
  latestContextGeneration = -1;
  contextSeqCounter = 0;
}

export function deriveWarmingScopeKey(
  activeSpaceId: string | null,
  activeMetaSpace: "otherRooms" | null,
): string {
  if (activeSpaceId !== null) return `space:${activeSpaceId}`;
  if (activeMetaSpace === "otherRooms") return "otherRooms";
  return "home";
}

function isDocumentHidden(): boolean {
  return typeof document !== "undefined" && document.hidden;
}

function resolveOrderedScopeRooms(
  clientId: string,
  activeSpaceId: string | null,
  activeMetaSpace: "otherRooms" | null,
): RoomSummary[] {
  const allRooms = useRoomStore.getState().rooms;
  const { spaces, roomFilters } = useSpaceStore.getState();
  const orderBySpace = useRoomOrderStore.getState().orderBySpace;

  const roomUpgradeIndex = buildRoomUpgradeIndex(allRooms);
  const currentRooms = filterCurrentRooms(
    allRooms.filter((room) => room.client_id === clientId),
  );

  if (activeSpaceId !== null) {
    const activeSpace = spaces.find(
      (space) => space.client_id === clientId && space.space_id === activeSpaceId,
    );
    if (!activeSpace) return [];
    const childRoomIds = new Set(
      resolveSpaceFilterRoomIds(
        roomFilters,
        activeSpace.client_id,
        activeSpace.space_id,
        roomUpgradeIndex,
      ),
    );
    const spaceOrderKey = `${clientId}:${activeSpaceId}`;
    return sortWithCache(
      currentRooms.filter((room) => childRoomIds.has(room.room_id)).filter(isVisibleRoom),
      orderBySpace[spaceOrderKey] ?? EMPTY_ORDER,
    );
  }

  if (activeMetaSpace === "otherRooms") {
    const knownSpaceRoomIds = collectKnownSpaceRoomIds(roomFilters, roomUpgradeIndex);
    const otherRoomsOrderKey = `${clientId}:${OTHER_ROOMS_ORDER_KEY}`;
    return sortWithCache(
      currentRooms
        .filter((room) => !room.is_direct)
        .filter((room) => !knownSpaceRoomIds.has(room.room_id))
        .filter(isVisibleRoom),
      orderBySpace[otherRoomsOrderKey] ?? EMPTY_ORDER,
    );
  }

  const homeOrderKey = `${clientId}:${HOME_ORDER_KEY}`;
  return sortWithCache(
    currentRooms.filter((room) => room.is_direct && room.room_type === RoomType.Default),
    orderBySpace[homeOrderKey] ?? EMPTY_ORDER,
  );
}

function hydrateTier3FrontendCaches(
  clientId: string,
  candidates: readonly WarmingCandidate[],
  senderAvatarUrls: readonly string[],
): void {
  const avatarUrls = senderAvatarUrls.slice(0, MAX_SPACE_WARMING_AVATAR_PRELOADS);
  for (const url of avatarUrls) {
    if (!url) continue;
    preloadAvatar(url, {
      clientId,
      size: "md",
      thumbnail: true,
    });
  }

  const eligibleTextCandidates = candidates
    .filter((candidate) => candidate.kind === "text" && candidate.score >= 0)
    .slice(0, MAX_TIER3_HYDRATED_TEXT_ROOMS);

  for (const candidate of eligibleTextCandidates) {
    if (getCachedRoomPermissions(clientId, candidate.roomId) === undefined) {
      void fetchRoomPermissions(clientId, candidate.roomId).catch(() => {});
    }

    const emoticonState = useEmoticonPacksStore.getState();
    const emoticonEntry = emoticonState.roomEntries[roomEmoticonKey(clientId, candidate.roomId)];
    if (!emoticonEntry || !emoticonEntry.loaded || emoticonEntry.stale) {
      void emoticonState
        .ensureRoomLoaded(clientId, candidate.roomId, { localOnly: true })
        .catch(() => {});
    }

    if (!hasCachedRoomPowerLevelTagsMeta(clientId, candidate.roomId)) {
      void warmRoomPowerLevelTagsMeta(clientId, candidate.roomId).catch(() => {});
    }
  }
}

export function useSpaceWarmingContext(): void {
  const activeClientId = useClientStore((state) => state.activeClientId);
  const activeSpaceId = useSpaceStore((state) => state.activeSpaceId);
  const activeMetaSpace = useSpaceStore((state) => state.activeMetaSpace);
  const syncStatus = useClientSyncStatusStore((state) =>
    activeClientId ? state.statuses[activeClientId] ?? null : null,
  );
  const [isVisible, setIsVisible] = useState<boolean>(() => !isDocumentHidden());
  const settledBootKeyRef = useRef<string | null>(null);
  const previousClientIdRef = useRef<string | null>(null);

  useEffect(() => {
    const previousClientId = previousClientIdRef.current;
    previousClientIdRef.current = activeClientId;
    if (previousClientId && previousClientId !== activeClientId) {
      const generation = workspaceGeneration();
      const contextSeq = nextWarmingContextSeq(generation);
      void setWarmingContext({
        clientId: previousClientId,
        contextSeq,
        scopeKey: "__inactive__",
        activeRoomId: null,
        candidates: [],
      }).catch(() => {});
    }
  }, [activeClientId]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const handleVisibilityChange = () => {
      setIsVisible(!document.hidden);
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, []);

  const isSyncReady =
    syncStatus?.lifecycle === "Running" && syncStatus?.room_list.kind === "Loaded";

  useEffect(() => {
    if (!activeClientId || !isSyncReady || !isVisible) return;

    let cancelled = false;
    const startGeneration = workspaceGeneration();
    const bootKey = `${startGeneration}:${activeClientId}`;
    const scopeKey = deriveWarmingScopeKey(activeSpaceId, activeMetaSpace);
    const delayMs =
      settledBootKeyRef.current === bootKey
        ? SPACE_WARMING_SWITCH_DEBOUNCE_MS
        : SPACE_WARMING_STARTUP_IDLE_MS;

    const timerId = globalThis.setTimeout(() => {
      if (
        cancelled
        || workspaceGeneration() !== startGeneration
        || isDocumentHidden()
        || useClientStore.getState().activeClientId !== activeClientId
      ) {
        return;
      }

      const liveSync = useClientSyncStatusStore.getState().statuses[activeClientId];
      if (liveSync?.lifecycle !== "Running" || liveSync?.room_list.kind !== "Loaded") {
        return;
      }

      settledBootKeyRef.current = bootKey;

      const rooms = resolveOrderedScopeRooms(
        activeClientId,
        activeSpaceId,
        activeMetaSpace,
      );
      const activeRoomId = useRoomStore.getState().activeRoomId;
      const lastRoomByScope = useNavigationMemoryStore.getState().lastRoomByScope;
      const notificationCounts = useNotificationStore.getState().roomUnread;
      const { roomsOpen, voiceOpen } = useRoomListSectionsStore.getState();
      const { warmRoomKeys, recentRoomIds } = getWarmTimelineSnapshot(activeClientId);

      const candidates = rankSpaceWarmingCandidates({
        rooms,
        activeRoomId,
        scopeKey,
        lastRoomByScope,
        warmTimelineRoomKeys: warmRoomKeys,
        sessionVisitedRoomIds: recentRoomIds,
        collapsedSections: { roomsOpen, voiceOpen },
        notificationCounts,
        nowMs: Date.now(),
      });

      const contextSeq = nextWarmingContextSeq(startGeneration);

      void setWarmingContext({
        clientId: activeClientId,
        contextSeq,
        scopeKey,
        activeRoomId,
        candidates,
      })
        .then((result) => {
          if (
            cancelled
            || !result.accepted
            || workspaceGeneration() !== startGeneration
            || !isLatestWarmingContextSeq(startGeneration, contextSeq)
            || isDocumentHidden()
            || useClientStore.getState().activeClientId !== activeClientId
          ) {
            return;
          }

          hydrateTier3FrontendCaches(
            activeClientId,
            candidates,
            result.sender_avatar_urls ?? [],
          );
        })
        .catch(() => {
          // Space warming is best-effort; absorb transient IPC/runtime errors.
        });
    }, delayMs);

    return () => {
      cancelled = true;
      globalThis.clearTimeout(timerId);
    };
  }, [activeClientId, activeSpaceId, activeMetaSpace, isSyncReady, isVisible]);
}
