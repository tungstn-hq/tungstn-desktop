import { useCallback, useEffect, useRef, type FocusEvent, type PointerEvent } from "react";
import { warmRoomIntent, type WarmRoomIntentKind } from "@/core/bridge/rooms";
import { RoomType, type RoomSummary } from "@/core/types";
import { fetchRoomPermissions, getCachedRoomPermissions } from "@/features/permissions";
import { preloadAvatar } from "@/shared/avatar-cache";
import { registerActiveWorkspaceResetter } from "@/stores/active-workspace-reset-registry";
import { useClientStore } from "@/stores/client-store";
import { workspaceGeneration } from "@/stores/workspace-generation";

export const ROOM_INTENT_HOVER_DWELL_MS = 100;
export const ROOM_INTENT_DEDUPE_WINDOW_MS = 4_000;
export const MAX_INTENT_AVATAR_PRELOADS = 12;

// Mirrors the backend's dedicated 1-room intent slot: deduplicate rapid
// hover->press transitions on the same room while re-warming if another room
// displaced the slot in between.
let lastWarmedIntent: { key: string; at: number } | null = null;

export function resetRoomRowIntentWarmingCache(): void {
  lastWarmedIntent = null;
}

registerActiveWorkspaceResetter("room-row-intent-warming", resetRoomRowIntentWarmingCache);

export interface RoomRowIntentHandlers {
  onPointerDown: (event: PointerEvent<HTMLButtonElement>) => void;
  onPointerEnter: (event: PointerEvent<HTMLButtonElement>) => void;
  onPointerLeave: (event: PointerEvent<HTMLButtonElement>) => void;
  onFocus: (event: FocusEvent<HTMLButtonElement>) => void;
  onBlur: (event: FocusEvent<HTMLButtonElement>) => void;
}

export function useRoomRowIntentWarming(
  room: Pick<RoomSummary, "client_id" | "room_id" | "membership" | "room_type">,
  isActive: boolean,
): RoomRowIntentHandlers {
  const eligible =
    !isActive
    && room.membership === "Joined"
    && room.room_type === RoomType.Default;
  const dwellTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearDwellTimer = useCallback(() => {
    if (dwellTimerRef.current !== null) {
      clearTimeout(dwellTimerRef.current);
      dwellTimerRef.current = null;
    }
  }, []);

  useEffect(() => clearDwellTimer, [clearDwellTimer, eligible, room.client_id, room.room_id]);

  const triggerIntent = useCallback(
    (intent: WarmRoomIntentKind) => {
      if (!eligible) return;

      const generation = workspaceGeneration();
      if (useClientStore.getState().activeClientId !== room.client_id) return;

      const key = `${room.client_id}\u0000${room.room_id}`;
      const now = Date.now();
      if (
        lastWarmedIntent
        && lastWarmedIntent.key === key
        && now - lastWarmedIntent.at < ROOM_INTENT_DEDUPE_WINDOW_MS
      ) {
        return;
      }
      lastWarmedIntent = { key, at: now };

      if (getCachedRoomPermissions(room.client_id, room.room_id) === undefined) {
        void fetchRoomPermissions(room.client_id, room.room_id).catch(() => {});
      }

      void warmRoomIntent(room.client_id, room.room_id, intent)
        .then((result) => {
          if (
            workspaceGeneration() !== generation
            || useClientStore.getState().activeClientId !== room.client_id
          ) {
            return;
          }
          const urls = (result.sender_avatar_urls ?? []).slice(0, MAX_INTENT_AVATAR_PRELOADS);
          for (const url of urls) {
            preloadAvatar(url, {
              clientId: room.client_id,
              size: "md",
              thumbnail: true,
            });
          }
        })
        .catch(() => {});
    },
    [eligible, room.client_id, room.room_id],
  );

  const scheduleHoverDwell = useCallback(() => {
    if (!eligible) return;
    clearDwellTimer();
    dwellTimerRef.current = setTimeout(() => {
      dwellTimerRef.current = null;
      triggerIntent("hover");
    }, ROOM_INTENT_HOVER_DWELL_MS);
  }, [clearDwellTimer, eligible, triggerIntent]);

  const onPointerDown = useCallback(
    (event: PointerEvent<HTMLButtonElement>) => {
      if (!eligible || event.button !== 0) return;
      clearDwellTimer();
      triggerIntent("press");
    },
    [clearDwellTimer, eligible, triggerIntent],
  );

  const onPointerEnter = useCallback(
    (_event: PointerEvent<HTMLButtonElement>) => {
      scheduleHoverDwell();
    },
    [scheduleHoverDwell],
  );

  const onPointerLeave = useCallback(
    (_event: PointerEvent<HTMLButtonElement>) => {
      clearDwellTimer();
    },
    [clearDwellTimer],
  );

  const onFocus = useCallback(
    (_event: FocusEvent<HTMLButtonElement>) => {
      scheduleHoverDwell();
    },
    [scheduleHoverDwell],
  );

  const onBlur = useCallback(
    (_event: FocusEvent<HTMLButtonElement>) => {
      clearDwellTimer();
    },
    [clearDwellTimer],
  );

  return {
    onPointerDown,
    onPointerEnter,
    onPointerLeave,
    onFocus,
    onBlur,
  };
}
