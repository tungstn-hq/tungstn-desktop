import { useEffect, useMemo, useState } from "react";
import { RoomType, type RoomSummary } from "@/core/types";
import { fetchRoomPermissions, getCachedRoomPermissions } from "@/features/permissions";
import { workspaceGeneration } from "@/stores/workspace-generation";

export const VOIP_PERMISSIONS_WARM_DEBOUNCE_MS = 200;
export const VOIP_PERMISSIONS_WARM_MAX_ROOMS = 12;
export const VOIP_PERMISSIONS_WARM_CONCURRENCY = 2;

export interface UseVoipPermissionsWarmOptions {
  enabled?: boolean;
}

interface VoipPermissionsWarmTarget {
  clientId: string;
  roomId: string;
}

function selectWarmTargets(rooms: readonly RoomSummary[]): VoipPermissionsWarmTarget[] {
  const targets: VoipPermissionsWarmTarget[] = [];
  const seen = new Set<string>();

  for (const room of rooms) {
    if (
      room.room_type !== RoomType.VoipRoom
      || room.membership !== "Joined"
      || Boolean(room.upgrade.successor_room_id)
    ) {
      continue;
    }
    const key = `${room.client_id}\u0001${room.room_id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    targets.push({ clientId: room.client_id, roomId: room.room_id });
    if (targets.length >= VOIP_PERMISSIONS_WARM_MAX_ROOMS) break;
  }

  return targets;
}

function isDocumentHidden(): boolean {
  return typeof document !== "undefined" && document.hidden;
}

export function useVoipPermissionsWarm(
  rooms: readonly RoomSummary[],
  options?: UseVoipPermissionsWarmOptions,
): void {
  const enabled = options?.enabled ?? true;
  const [isVisible, setIsVisible] = useState<boolean>(() => !isDocumentHidden());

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

  // Key the effect by stable (client_id, room_id) identity in visible order so
  // unrelated RoomSummary updates (unreads, push rules, etc.) do not reset the debounce.
  const targetKey = useMemo(() => {
    if (!enabled) return "";
    return selectWarmTargets(rooms)
      .map((target) => `${target.clientId}\u0001${target.roomId}`)
      .join("\u0000");
  }, [enabled, rooms]);

  const targets = useMemo<VoipPermissionsWarmTarget[]>(
    () => (targetKey === ""
      ? []
      : targetKey.split("\u0000").map((entry) => {
          const [clientId, roomId] = entry.split("\u0001");
          return { clientId: clientId!, roomId: roomId! };
        })),
    [targetKey],
  );

  useEffect(() => {
    if (!enabled || targets.length === 0 || !isVisible || isDocumentHidden()) return;

    let cancelled = false;
    const startGeneration = workspaceGeneration();

    const shouldStop = () =>
      cancelled || workspaceGeneration() !== startGeneration || isDocumentHidden();

    const runBatch = async () => {
      if (shouldStop()) return;

      const uncached = targets.filter(({ clientId, roomId }) => {
        const cached = getCachedRoomPermissions(clientId, roomId);
        return cached?.status !== "ready" && cached?.status !== "loading";
      });
      if (uncached.length === 0) return;

      let nextIndex = 0;
      const workerCount = Math.min(VOIP_PERMISSIONS_WARM_CONCURRENCY, uncached.length);

      const worker = async () => {
        while (!shouldStop()) {
          const currentIndex = nextIndex;
          nextIndex += 1;
          if (currentIndex >= uncached.length) return;

          const target = uncached[currentIndex]!;
          const cached = getCachedRoomPermissions(target.clientId, target.roomId);
          if (cached?.status === "ready" || cached?.status === "loading") {
            continue;
          }

          try {
            await fetchRoomPermissions(target.clientId, target.roomId);
          } catch {
            // Transient errors are absorbed; foreground click will re-fetch if needed.
          }
        }
      };

      await Promise.all(Array.from({ length: workerCount }, () => worker()));
    };

    const timerId = globalThis.setTimeout(() => {
      void runBatch();
    }, VOIP_PERMISSIONS_WARM_DEBOUNCE_MS);

    return () => {
      cancelled = true;
      globalThis.clearTimeout(timerId);
    };
  }, [enabled, isVisible, targets]);
}
