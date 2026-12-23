import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { onCoreEvent } from "@/core/bridge/events";
import * as roomBridge from "@/core/bridge/rooms";
import * as spaceBridge from "@/core/bridge/spaces";
import type {
  MemberInfo,
  RoomModerationState,
  RoomPowerLevelState,
  RoomPowerLevelTags,
  RoomType,
} from "@/core/types";
import { invalidateRoomPermissionsCache } from "@/features/permissions";
import {
  createTagContext,
  defaultTagLabels,
  type TagContext,
} from "@/features/room-members";
import { subscribeWorkspaceGeneration, workspaceGeneration } from "@/stores/workspace-generation";

export const PEOPLE_EVENT_RELOAD_DEBOUNCE_MS = 250;

interface PeopleState {
  members: MemberInfo[];
  levels: RoomPowerLevelState | null;
  tags: RoomPowerLevelTags | null;
  moderation: RoomModerationState | null;
  membersError: string | null;
  levelsError: string | null;
  tagsError: string | null;
  moderationError: string | null;
}

interface PeopleTarget {
  clientId: string;
  roomId: string;
  name: string;
  kind: "room" | "space";
  roomType?: RoomType;
  isDirect?: boolean;
}

export interface PeopleContext extends PeopleState, PeopleTarget {
  tagContext: TagContext;
  /** True only before the first snapshot settles. Background refreshes never flip this back to true. */
  loading: boolean;
  initialLoading: boolean;
  refreshing: boolean;
  saving: boolean;
  canKick: boolean;
  pendingUserIds: ReadonlySet<string>;
  refreshError: string | null;
  reload: () => Promise<void>;
  reloadPeople: () => Promise<void>;
  save: (write: () => Promise<void>) => Promise<void>;
  runMemberAction: (userId: string, write: () => Promise<void>) => Promise<void>;
  runBatchAction: (userIds: readonly string[], write: () => Promise<void>) => Promise<void>;
}

const RoomPeopleContext = createContext<PeopleContext | null>(null);
const empty: PeopleState = {
  members: [],
  levels: null,
  tags: null,
  moderation: null,
  membersError: null,
  levelsError: null,
  tagsError: null,
  moderationError: null,
};

const fallbackTags: RoomPowerLevelTags = {
  source: "None",
  tags: [],
  can_edit: false,
};

function readError(result: PromiseSettledResult<unknown>): string | null {
  if (result.status === "fulfilled") return null;
  return result.reason instanceof Error ? result.reason.message : String(result.reason);
}

function readOptionalTagFetcher(): typeof roomBridge.getRoomPowerLevelTags | undefined {
  try {
    const fn = roomBridge.getRoomPowerLevelTags;
    return typeof fn === "function" ? fn : undefined;
  } catch {
    return undefined;
  }
}

interface ProviderProps extends PeopleTarget {
  children: ReactNode;
  onPermissionsChanged: () => Promise<void>;
}

export function RoomPeopleProvider(props: ProviderProps) {
  const generation = useSyncExternalStore(subscribeWorkspaceGeneration, workspaceGeneration);
  return <ScopedRoomPeople key={JSON.stringify([props.clientId, props.roomId, generation])} {...props} generation={generation} />;
}

function ScopedRoomPeople({
  children, clientId, roomId, name, kind, roomType, isDirect, onPermissionsChanged, generation,
}: ProviderProps & { generation: number }) {
  const { t } = useTranslation();
  const [data, setData] = useState(empty);
  const [initialLoading, setInitialLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [pendingUserIds, setPendingUserIds] = useState<ReadonlySet<string>>(() => new Set());
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const initialLoadingRef = useRef(true);
  const writing = useRef(false);
  const mounted = useRef(false);
  const revision = useRef(0);
  const debounceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingUserCounts = useRef<Map<string, number>>(new Map());
  const queuedMemberActions = useRef(0);
  const anyQueuedWriteSucceeded = useRef(false);
  const mutationQueue = useRef<Promise<void>>(Promise.resolve());

  const clearScheduledRead = useCallback(() => {
    if (debounceTimer.current !== null) {
      clearTimeout(debounceTimer.current);
      debounceTimer.current = null;
    }
  }, []);

  const syncPendingUsers = useCallback(() => {
    if (!mounted.current) return;
    setPendingUserIds(new Set(pendingUserCounts.current.keys()));
  }, []);

  const addPendingUsers = useCallback((userIds: readonly string[]) => {
    for (const userId of userIds) {
      pendingUserCounts.current.set(userId, (pendingUserCounts.current.get(userId) ?? 0) + 1);
    }
    syncPendingUsers();
  }, [syncPendingUsers]);

  const removePendingUsers = useCallback((userIds: readonly string[]) => {
    for (const userId of userIds) {
      const next = (pendingUserCounts.current.get(userId) ?? 0) - 1;
      if (next <= 0) {
        pendingUserCounts.current.delete(userId);
      } else {
        pendingUserCounts.current.set(userId, next);
      }
    }
    syncPendingUsers();
  }, [syncPendingUsers]);

  const read = useCallback(async () => {
    clearScheduledRead();
    const request = ++revision.current;
    if (!initialLoadingRef.current) {
      setRefreshing(true);
    }
    const fetchTags = readOptionalTagFetcher();
    const [members, levels, tags, moderation] = await Promise.allSettled([
      kind === "room" ? roomBridge.getRoomMembers(clientId, roomId) : spaceBridge.getSpaceMembers(clientId, roomId),
      roomBridge.getRoomPowerLevels(clientId, roomId),
      fetchTags ? fetchTags(clientId, roomId) : Promise.resolve(fallbackTags),
      kind === "room" ? roomBridge.getRoomModerationState(clientId, roomId) : spaceBridge.getSpaceModerationState(clientId, roomId),
    ]);
    if (!mounted.current || revision.current !== request) return;
    const membersError = readError(members);
    const levelsError = readError(levels);
    const tagsError = readError(tags);
    const moderationError = readError(moderation);
    setData((previous) => ({
      members: members.status === "fulfilled" ? members.value : previous.members,
      levels: levels.status === "fulfilled" ? levels.value : previous.levels,
      tags: tags.status === "fulfilled" ? tags.value : previous.tags,
      moderation: moderation.status === "fulfilled" ? moderation.value : previous.moderation,
      membersError,
      levelsError,
      tagsError,
      moderationError,
    }));
    const readProblem = membersError ?? levelsError ?? tagsError ?? moderationError;
    if (!readProblem) {
      setRefreshError(null);
    }
    initialLoadingRef.current = false;
    setInitialLoading(false);
    setRefreshing(false);
    return readProblem;
  }, [clearScheduledRead, clientId, kind, roomId]);

  const scheduleEventRead = useCallback(() => {
    clearScheduledRead();
    debounceTimer.current = setTimeout(() => {
      debounceTimer.current = null;
      if (!mounted.current) return;
      void read();
    }, PEOPLE_EVENT_RELOAD_DEBOUNCE_MS);
  }, [clearScheduledRead, read]);

  useEffect(() => {
    mounted.current = true;
    const unsubscribe = onCoreEvent((event) => {
      if (event.domain === "ResyncNeeded" || (event.domain === "RoomUpdated"
        && event.payload.client_id === clientId && event.payload.room_id === roomId)) {
        scheduleEventRead();
      }
    });
    void read();
    return () => {
      mounted.current = false;
      revision.current++;
      clearScheduledRead();
      unsubscribe();
    };
  }, [clearScheduledRead, clientId, read, roomId, scheduleEventRead]);

  const refresh = useCallback(async (afterWrite = false) => {
    clearScheduledRead();
    const [people, permissions] = await Promise.allSettled([read(), onPermissionsChanged()]);
    if (!mounted.current) return;
    const problem = readError(permissions) ?? (people.status === "fulfilled" ? people.value : readError(people));
    setRefreshError(afterWrite && problem
      ? t("roomPeople.refreshAfterSave", { defaultValue: "Change saved. Refresh to see the latest settings. {{reason}}", reason: problem })
      : problem ?? null);
  }, [clearScheduledRead, onPermissionsChanged, read, t]);

  const enqueueMutation = useCallback(<T,>(task: () => Promise<T>): Promise<T> => {
    const run = mutationQueue.current.then(task, task);
    mutationQueue.current = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }, []);

  const save = useCallback(async (write: () => Promise<void>) => {
    if (!mounted.current || generation !== workspaceGeneration() || writing.current || initialLoadingRef.current) {
      throw new Error(t("roomPeople.waitForUpdate", { defaultValue: "Wait for the current update to finish." }));
    }
    clearScheduledRead();
    writing.current = true;
    setSaving(true);
    try {
      await enqueueMutation(async () => {
        if (!mounted.current || generation !== workspaceGeneration()) {
          throw new Error(t("roomPeople.waitForUpdate", { defaultValue: "Wait for the current update to finish." }));
        }
        await write();
      });
      invalidateRoomPermissionsCache(clientId, roomId);
      if (mounted.current) await refresh(true);
    } finally {
      writing.current = false;
      if (mounted.current) setSaving(false);
    }
  }, [clearScheduledRead, clientId, enqueueMutation, generation, refresh, roomId, t]);

  const runMemberAction = useCallback(async (userId: string, write: () => Promise<void>) => {
    if (!mounted.current || generation !== workspaceGeneration()) {
      throw new Error(t("roomPeople.waitForUpdate", { defaultValue: "Wait for the current update to finish." }));
    }
    if (pendingUserCounts.current.has(userId)) {
      throw new Error(t("roomPeople.waitForUpdate", { defaultValue: "Wait for the current update to finish." }));
    }
    clearScheduledRead();
    queuedMemberActions.current += 1;
    addPendingUsers([userId]);
    try {
      await enqueueMutation(async () => {
        if (!mounted.current || generation !== workspaceGeneration()) {
          throw new Error(t("roomPeople.waitForUpdate", { defaultValue: "Wait for the current update to finish." }));
        }
        await write();
      });
      anyQueuedWriteSucceeded.current = true;
      invalidateRoomPermissionsCache(clientId, roomId);
    } finally {
      queuedMemberActions.current = Math.max(0, queuedMemberActions.current - 1);
      removePendingUsers([userId]);
      if (queuedMemberActions.current === 0) {
        const shouldRefresh = anyQueuedWriteSucceeded.current;
        anyQueuedWriteSucceeded.current = false;
        if (shouldRefresh && mounted.current) {
          await refresh(true);
        }
      }
    }
  }, [addPendingUsers, clearScheduledRead, clientId, enqueueMutation, generation, refresh, removePendingUsers, roomId, t]);

  const runBatchAction = useCallback(async (userIds: readonly string[], write: () => Promise<void>) => {
    if (!mounted.current || generation !== workspaceGeneration()) {
      throw new Error(t("roomPeople.waitForUpdate", { defaultValue: "Wait for the current update to finish." }));
    }
    clearScheduledRead();
    queuedMemberActions.current += 1;
    addPendingUsers(userIds);
    try {
      await enqueueMutation(async () => {
        if (!mounted.current || generation !== workspaceGeneration()) {
          throw new Error(t("roomPeople.waitForUpdate", { defaultValue: "Wait for the current update to finish." }));
        }
        await write();
      });
    } finally {
      queuedMemberActions.current = Math.max(0, queuedMemberActions.current - 1);
      removePendingUsers(userIds);
      anyQueuedWriteSucceeded.current = true;
      invalidateRoomPermissionsCache(clientId, roomId);
      if (queuedMemberActions.current === 0) {
        anyQueuedWriteSucceeded.current = false;
        if (mounted.current) {
          await refresh(true);
        }
      }
    }
  }, [addPendingUsers, clearScheduledRead, clientId, enqueueMutation, generation, refresh, removePendingUsers, roomId, t]);

  const reloadPeople = useCallback(async () => {
    await read();
  }, [read]);

  const labels = useMemo(() => defaultTagLabels(t), [t]);
  const tagContext = useMemo(
    () => createTagContext({ tags: data.tags, powerLevels: data.levels, labels }),
    [data.levels, data.tags, labels],
  );
  const canKick = useMemo(() => {
    if (!data.levels) return false;
    if (data.levels.current_user_is_creator) return true;
    return data.levels.current_user_power_level !== null
      && data.levels.current_user_power_level >= data.levels.defaults.kick;
  }, [data.levels]);

  return (
    <RoomPeopleContext.Provider
      value={{
        ...data,
        tagContext,
        clientId,
        roomId,
        name,
        kind,
        roomType,
        isDirect,
        loading: initialLoading,
        initialLoading,
        refreshing,
        saving,
        canKick,
        pendingUserIds,
        refreshError,
        reload: refresh,
        reloadPeople,
        save,
        runMemberAction,
        runBatchAction,
      }}
    >
      {children}
    </RoomPeopleContext.Provider>
  );
}

export function useRoomPeople(): PeopleContext {
  const context = useContext(RoomPeopleContext);
  if (!context) throw new Error("Room people settings require RoomPeopleProvider");
  return context;
}

export function useOptionalRoomPeople(): PeopleContext | null {
  return useContext(RoomPeopleContext);
}
