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

interface PeopleContext extends PeopleState, PeopleTarget {
  tagContext: TagContext;
  loading: boolean;
  saving: boolean;
  refreshError: string | null;
  reload: () => Promise<void>;
  reloadPeople: () => Promise<void>;
  save: (write: () => Promise<void>) => Promise<void>;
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
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const writing = useRef(false);
  const mounted = useRef(false);
  const revision = useRef(0);

  const read = useCallback(async () => {
    const request = ++revision.current;
    setLoading(true);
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
      levels: levels.status === "fulfilled" ? levels.value : null,
      tags: tags.status === "fulfilled" ? tags.value : previous.tags,
      moderation: moderation.status === "fulfilled" ? moderation.value : null,
      membersError,
      levelsError,
      tagsError,
      moderationError,
    }));
    setLoading(false);
    return membersError ?? levelsError ?? tagsError ?? moderationError;
  }, [clientId, kind, roomId]);

  useEffect(() => {
    mounted.current = true;
    const unsubscribe = onCoreEvent((event) => {
      if (event.domain === "ResyncNeeded" || (event.domain === "RoomUpdated"
        && event.payload.client_id === clientId && event.payload.room_id === roomId)) {
        void read();
      }
    });
    void read();
    return () => {
      mounted.current = false;
      revision.current++;
      unsubscribe();
    };
  }, [clientId, read, roomId]);

  async function refresh(afterWrite = false) {
    const [people, permissions] = await Promise.allSettled([read(), onPermissionsChanged()]);
    if (!mounted.current) return;
    const problem = readError(permissions) ?? (people.status === "fulfilled" ? people.value : readError(people));
    setRefreshError(afterWrite && problem
      ? t("roomPeople.refreshAfterSave", { defaultValue: "Change saved. Refresh to see the latest settings. {{reason}}", reason: problem })
      : problem ?? null);
  }

  const save = async (write: () => Promise<void>) => {
    if (!mounted.current || generation !== workspaceGeneration() || writing.current || loading) {
      throw new Error(t("roomPeople.waitForUpdate", { defaultValue: "Wait for the current update to finish." }));
    }
    writing.current = true;
    setSaving(true);
    try {
      await write();
      invalidateRoomPermissionsCache(clientId, roomId);
      if (mounted.current) await refresh(true);
    } finally {
      writing.current = false;
      if (mounted.current) setSaving(false);
    }
  };

  const reloadPeople = useCallback(async () => {
    await read();
  }, [read]);

  const labels = useMemo(() => defaultTagLabels(t), [t]);
  const tagContext = useMemo(
    () => createTagContext({ tags: data.tags, powerLevels: data.levels, labels }),
    [data.levels, data.tags, labels],
  );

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
        loading,
        saving,
        refreshError,
        reload: refresh,
        reloadPeople,
        save,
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
