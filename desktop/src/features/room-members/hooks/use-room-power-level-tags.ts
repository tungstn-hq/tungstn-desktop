import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { onCoreEvent } from "@/core/bridge/events";
import * as roomBridge from "@/core/bridge/rooms";
import * as spaceBridge from "@/core/bridge/spaces";
import type { MemberInfo, RoomPowerLevelState, RoomPowerLevelTags } from "@/core/types";
import {
  createTagContext,
  defaultTagLabels,
  resolveMemberTag,
  roleForPowerLevel,
  type ResolvedTag,
  type TagContext,
} from "../model/power-level-tags";

export interface UseRoomPowerLevelTagsOptions {
  enabled?: boolean;
  kind?: "room" | "space";
}

export interface UseRoomPowerLevelTagsResult {
  ctx: TagContext;
  tagByUserId: ReadonlyMap<string, ResolvedTag>;
  members: MemberInfo[];
  powerLevels: RoomPowerLevelState | null;
  rawTags: RoomPowerLevelTags | null;
  loading: boolean;
  reload: () => Promise<void>;
  applyOptimisticLevelChange: (userId: string, nextLevel: number) => void;
}

const emptyTags: RoomPowerLevelTags = {
  source: "None",
  tags: [],
  can_edit: false,
};

function readBridgeFn<T extends object, K extends keyof T>(
  bridge: T,
  key: K,
): T[K] | undefined {
  try {
    const value = bridge[key];
    return typeof value === "function" ? value : undefined;
  } catch {
    return undefined;
  }
}

export function useRoomPowerLevelTags(
  clientId: string | null | undefined,
  roomId: string | null | undefined,
  options: UseRoomPowerLevelTagsOptions = {},
): UseRoomPowerLevelTagsResult {
  const { enabled = true, kind = "room" } = options;
  const { t } = useTranslation();
  const [members, setMembers] = useState<MemberInfo[]>([]);
  const [powerLevels, setPowerLevels] = useState<RoomPowerLevelState | null>(null);
  const [rawTags, setRawTags] = useState<RoomPowerLevelTags | null>(null);
  const [loading, setLoading] = useState(Boolean(enabled && clientId && roomId));
  const mounted = useRef(true);
  const revision = useRef(0);

  const reload = useCallback(async () => {
    if (!enabled || !clientId || !roomId) return;
    const request = ++revision.current;
    setLoading(true);

    const fetchMembers = kind === "space"
      ? readBridgeFn(spaceBridge, "getSpaceMembers")
      : readBridgeFn(roomBridge, "getRoomMembers");
    const fetchLevels = readBridgeFn(roomBridge, "getRoomPowerLevels");
    const fetchTags = readBridgeFn(roomBridge, "getRoomPowerLevelTags");

    const [membersResult, levelsResult, tagsResult] = await Promise.allSettled([
      fetchMembers ? fetchMembers(clientId, roomId) : Promise.resolve([]),
      fetchLevels ? fetchLevels(clientId, roomId) : Promise.resolve(null),
      fetchTags ? fetchTags(clientId, roomId) : Promise.resolve(emptyTags),
    ]);

    if (!mounted.current || revision.current !== request) return;

    if (membersResult.status === "fulfilled" && Array.isArray(membersResult.value)) {
      setMembers(membersResult.value);
    }
    if (levelsResult.status === "fulfilled" && levelsResult.value && typeof levelsResult.value === "object") {
      setPowerLevels(levelsResult.value);
    }
    if (tagsResult.status === "fulfilled" && tagsResult.value && Array.isArray(tagsResult.value.tags)) {
      setRawTags(tagsResult.value);
    }
    setLoading(false);
  }, [clientId, enabled, kind, roomId]);

  useEffect(() => {
    mounted.current = true;
    revision.current += 1;
    setMembers([]);
    setPowerLevels(null);
    setRawTags(null);

    if (!enabled || !clientId || !roomId) {
      setLoading(false);
      return () => {
        mounted.current = false;
      };
    }

    const unsubscribe = onCoreEvent((event) => {
      if (
        event.domain === "ResyncNeeded"
        || (
          event.domain === "RoomUpdated"
          && event.payload.client_id === clientId
          && event.payload.room_id === roomId
        )
      ) {
        void reload();
      }
    });

    void reload();

    return () => {
      mounted.current = false;
      revision.current += 1;
      unsubscribe();
    };
  }, [clientId, enabled, reload, roomId]);

  const applyOptimisticLevelChange = useCallback((userId: string, nextLevel: number) => {
    setMembers((currentMembers) =>
      currentMembers.map((entry) =>
        entry.user_id === userId
          ? {
            ...entry,
            power_level: nextLevel,
            role: roleForPowerLevel(nextLevel),
          }
          : entry,
      ),
    );
    setPowerLevels((currentLevels) => {
      if (!currentLevels) return currentLevels;
      const others = currentLevels.users.filter((entry) => entry.user_id !== userId);
      const existing = currentLevels.users.find((entry) => entry.user_id === userId);
      const nextUsers = nextLevel === currentLevels.defaults.users_default
        ? others
        : [
          ...others,
          {
            user_id: userId,
            display_name: existing?.display_name ?? null,
            avatar_url: existing?.avatar_url ?? null,
            power_level: nextLevel,
            can_edit: existing?.can_edit ?? true,
          },
        ];
      return { ...currentLevels, users: nextUsers };
    });
  }, []);

  const labels = useMemo(() => defaultTagLabels(t), [t]);
  const ctx = useMemo(
    () => createTagContext({ tags: rawTags, powerLevels, labels }),
    [labels, powerLevels, rawTags],
  );
  const tagByUserId = useMemo(() => {
    const map = new Map<string, ResolvedTag>();
    for (const member of members) {
      map.set(member.user_id, resolveMemberTag(member, ctx, powerLevels));
    }
    return map;
  }, [ctx, members, powerLevels]);

  return {
    ctx,
    tagByUserId,
    members,
    powerLevels,
    rawTags,
    loading,
    reload,
    applyOptimisticLevelChange,
  };
}
