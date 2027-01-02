import { useCallback, useEffect, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/react/shallow";
import type { MemberInfo, RoomPowerLevelState, RoomPowerLevelTags } from "@/core/types";
import {
  createTagContext,
  createUserTagLookup,
  defaultTagLabels,
  type TagContext,
  type UserTagLookup,
} from "../model/power-level-tags";
import {
  registerRoomPowerLevelTagsConsumer,
  roomPowerLevelTagsKey,
  useRoomPowerLevelTagsStore,
  type RoomPowerLevelTagsKind,
} from "../state/room-power-level-tags-store";

export interface UseRoomPowerLevelTagsOptions {
  enabled?: boolean;
  kind?: RoomPowerLevelTagsKind;
  includeMembers?: boolean;
}

export interface UseRoomPowerLevelTagsResult {
  ctx: TagContext;
  tagByUserId: UserTagLookup;
  members: MemberInfo[];
  powerLevels: RoomPowerLevelState | null;
  rawTags: RoomPowerLevelTags | null;
  loading: boolean;
  reload: () => Promise<void>;
  applyOptimisticLevelChange: (userId: string, nextLevel: number) => void;
}

const EMPTY_MEMBERS: MemberInfo[] = [];

export function useRoomPowerLevelTags(
  clientId: string | null | undefined,
  roomId: string | null | undefined,
  options: UseRoomPowerLevelTagsOptions = {},
): UseRoomPowerLevelTagsResult {
  const { enabled = true, kind = "room", includeMembers = false } = options;
  const { t } = useTranslation();
  const key = enabled && clientId && roomId ? roomPowerLevelTagsKey(clientId, roomId) : null;

  const {
    powerLevels,
    rawTags,
    members,
    loading,
    needsMeta,
    needsMembers,
  } = useRoomPowerLevelTagsStore(
    useShallow((state) => {
      if (!key) {
        return {
          powerLevels: null,
          rawTags: null,
          members: EMPTY_MEMBERS,
          loading: false,
          needsMeta: false,
          needsMembers: false,
        };
      }
      const entry = state.entries[key];
      const hasMeta = entry?.hasMeta ?? false;
      const loadingMeta = entry?.loadingMeta ?? false;
      const metaFailed = entry?.metaFailed ?? false;
      const hasMembers = entry?.hasMembers ?? false;
      const loadingMembers = entry?.loadingMembers ?? false;
      const membersFailed = entry?.membersFailed ?? false;
      const metaPending = !entry || loadingMeta || (!hasMeta && !metaFailed);
      const membersPending = includeMembers && (loadingMembers || (!hasMembers && !membersFailed));
      return {
        powerLevels: entry?.powerLevels ?? null,
        rawTags: entry?.rawTags ?? null,
        members: includeMembers ? (entry?.members ?? EMPTY_MEMBERS) : EMPTY_MEMBERS,
        loading: metaPending || membersPending,
        needsMeta: !hasMeta && !metaFailed,
        needsMembers: includeMembers && !hasMembers && !membersFailed,
      };
    }),
  );

  const ensureLoaded = useRoomPowerLevelTagsStore((state) => state.ensureLoaded);
  const storeApplyOptimistic = useRoomPowerLevelTagsStore(
    (state) => state.applyOptimisticLevelChange,
  );

  useEffect(() => {
    if (!enabled || !clientId || !roomId) return;
    return registerRoomPowerLevelTagsConsumer(clientId, roomId, {
      kind,
      includeMembers,
    });
  }, [clientId, enabled, includeMembers, kind, roomId]);

  useEffect(() => {
    if (!enabled || !clientId || !roomId) return;
    if (!needsMeta && !needsMembers) return;
    void ensureLoaded(clientId, roomId, { kind, includeMembers });
  }, [clientId, enabled, ensureLoaded, includeMembers, kind, needsMembers, needsMeta, roomId]);

  const reload = useCallback(async () => {
    if (!enabled || !clientId || !roomId) return;
    await ensureLoaded(clientId, roomId, { kind, includeMembers, force: true });
  }, [clientId, enabled, ensureLoaded, includeMembers, kind, roomId]);

  const applyOptimisticLevelChange = useCallback((userId: string, nextLevel: number) => {
    if (!clientId || !roomId) return;
    storeApplyOptimistic(clientId, roomId, userId, nextLevel);
  }, [clientId, roomId, storeApplyOptimistic]);

  const labels = useMemo(() => defaultTagLabels(t), [t]);
  const ctx = useMemo(
    () => createTagContext({ tags: rawTags, powerLevels, labels }),
    [labels, powerLevels, rawTags],
  );
  const tagByUserId = useMemo(
    () => createUserTagLookup({
      ctx,
      powerLevels,
      members: includeMembers ? members : undefined,
    }),
    [ctx, includeMembers, members, powerLevels],
  );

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
