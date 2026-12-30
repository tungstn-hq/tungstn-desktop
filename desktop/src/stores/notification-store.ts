import i18next from "i18next";
import { toast } from "sonner";
import { create } from "zustand";
import {
  getNotificationState,
  setRoomNotificationSetting as setRoomNotificationSettingBridge,
} from "@/core/bridge/rooms";
import { setSpaceNotificationSetting as setSpaceNotificationSettingBridge } from "@/core/bridge/spaces";
import type {
  GlobalNotificationState,
  InboxMention,
  RailUnreadCounts,
  RoomNotificationModeSetting,
  RoomNotificationState,
  SpaceNotificationState,
  SpaceNotificationSummary,
  SpaceNotificationUpdateResult,
} from "@/core/types";
import { retainEqualValue } from "@/lib/retain-equal-value";
import { createSingleFlightByKey } from "@/lib/single-flight";
import { useRoomStore } from "./room-store";
import { workspaceGeneration } from "./workspace-generation";

export const SPACE_NOTIFICATION_PROGRESS_TOAST_DELAY_MS = 350;

export interface UnreadState {
  unread: number;
  highlights: number;
}

export interface PendingSpaceNotificationUpdate {
  clientId: string;
  spaceId: string;
  spaceName: string;
  mode: RoomNotificationModeSetting;
  operationId: number | null;
  totalRooms: number;
  completedRooms: number;
  failedRooms: number;
}

export interface SpaceNotificationUpdateProgressPayload {
  client_id: string;
  space_id: string;
  operation_id: number;
  mode: RoomNotificationModeSetting;
  total_rooms: number;
  completed_rooms: number;
  failed_rooms: number;
  done: boolean;
}

interface NotificationState {
  mentions: InboxMention[];
  isLoading: boolean;
  hasInitialized: boolean;
  error: string | null;
  roomNotifications: Record<string, RoomNotificationState>;
  spaceNotifications: Record<string, SpaceNotificationState>;
  roomUnread: Record<string, UnreadState>;
  spaceUnread: Record<string, UnreadState>;
  pendingRoomNotifications: Record<string, true>;
  pendingSpaceNotifications: Record<string, PendingSpaceNotificationUpdate>;
  reset: () => void;
  clearClient: (clientId: string) => void;
  hydrate: (clientId?: string | null) => Promise<void>;
  syncState: (state: GlobalNotificationState) => void;
  applyRoomUnread: (clientId: string, roomId: string, unread: number, highlights: number) => void;
  applySpaceRailNotifications: (
    clientId: string,
    generation: number,
    badgeRevision: number,
    spaceNotifications: Readonly<Partial<Record<string, SpaceNotificationSummary>>> | undefined,
    spaceUnread?: Readonly<Partial<Record<string, RailUnreadCounts>>>,
    railSpaceIds?: ReadonlySet<string>,
  ) => void;
  applySpaceNotificationUpdateProgress: (payload: SpaceNotificationUpdateProgressPayload) => void;
  setRoomNotificationSetting: (
    clientId: string,
    roomId: string,
    mode: RoomNotificationModeSetting,
  ) => Promise<boolean>;
  setSpaceNotificationSetting: (
    clientId: string,
    spaceId: string,
    spaceName: string,
    mode: RoomNotificationModeSetting,
  ) => Promise<SpaceNotificationUpdateResult | null>;
}

export function roomUnreadKey(clientId: string, roomId: string) {
  return `${clientId}:${roomId}`;
}

export function spaceUnreadKey(clientId: string, spaceId: string) {
  return `${clientId}:${spaceId}`;
}

function spaceNotificationToastId(key: string): string {
  return `space-notify:${key}`;
}

function roomNotificationsToUnread(
  rooms: Record<string, RoomNotificationState>,
): Record<string, UnreadState> {
  return Object.fromEntries(
    Object.entries(rooms).map(([key, room]) => [
      key,
      { unread: room.unread_count, highlights: room.highlight_count },
    ]),
  );
}

function spaceNotificationsToUnread(
  spaces: Record<string, SpaceNotificationState>,
): Record<string, UnreadState> {
  return Object.fromEntries(
    Object.entries(spaces).map(([key, space]) => [
      key,
      { unread: space.unread_count, highlights: space.highlight_count },
    ]),
  );
}

function indexRooms(state: GlobalNotificationState): Record<string, RoomNotificationState> {
  return Object.fromEntries(
    state.rooms.map((room) => [roomUnreadKey(room.client_id, room.room_id), room]),
  );
}

function indexSpaces(state: GlobalNotificationState): Record<string, SpaceNotificationState> {
  return Object.fromEntries(
    state.spaces.map((space) => [spaceUnreadKey(space.client_id, space.space_id), space]),
  );
}

function formatSpaceProgressToast(spaceName: string, completed: number, total: number): string {
  if (total > 0) {
    return i18next.t("notifications.spaceToast.updatingProgress", {
      defaultValue: "Updating {{name}}… ({{completed}}/{{total}})",
      name: spaceName,
      completed,
      total,
    });
  }
  return i18next.t("notifications.spaceToast.updating", {
    defaultValue: "Updating {{name}}…",
    name: spaceName,
  });
}

function formatSpaceSuccessToast(
  spaceName: string,
  mode: RoomNotificationModeSetting,
  updatedRooms: number,
): string {
  switch (mode) {
    case "DontNotify":
      return i18next.t("notifications.spaceToast.muted", {
        name: spaceName,
        count: updatedRooms,
        defaultValue_one: "Muted {{name}} ({{count}} room)",
        defaultValue_other: "Muted {{name}} ({{count}} rooms)",
      });
    case "MentionsOnly":
      return i18next.t("notifications.spaceToast.mentionsOnly", {
        name: spaceName,
        count: updatedRooms,
        defaultValue_one: "{{name}} set to mentions only ({{count}} room)",
        defaultValue_other: "{{name}} set to mentions only ({{count}} rooms)",
      });
    case "Notify":
      return i18next.t("notifications.spaceToast.allMessages", {
        name: spaceName,
        count: updatedRooms,
        defaultValue_one: "{{name}} set to all messages ({{count}} room)",
        defaultValue_other: "{{name}} set to all messages ({{count}} rooms)",
      });
    case "Default":
      return i18next.t("notifications.spaceToast.default", {
        name: spaceName,
        count: updatedRooms,
        defaultValue_one: "{{name}} reset to default notifications ({{count}} room)",
        defaultValue_other: "{{name}} reset to default notifications ({{count}} rooms)",
      });
  }
}

interface ActiveSpaceNotificationOp {
  requestSeq: number;
  clientId: string;
  spaceId: string;
  spaceName: string;
  mode: RoomNotificationModeSetting;
  operationId: number | null;
  toastTimer: ReturnType<typeof setTimeout> | null;
  toastShown: boolean;
}

interface SupersededUnboundOp {
  requestSeq: number;
  mode: RoomNotificationModeSetting;
}

let notificationRequest = 0;
let roomNotificationRequestSeq = 0;
let spaceNotificationRequestSeq = 0;
const hydrateSingleFlight = createSingleFlightByKey();
const railRevisionByClient = new Map<string, { generation: number; badgeRevision: number }>();
const railSpaceIdsByClient = new Map<string, Set<string>>();
const activeRoomNotificationSeq = new Map<string, number>();
const activeSpaceNotificationOps = new Map<string, ActiveSpaceNotificationOp>();
const supersededUnboundByKey = new Map<string, SupersededUnboundOp[]>();
const highestSeenOpIdByKey = new Map<string, number>();
const lastCompletedOpIdByKey = new Map<string, number>();

function removeSupersededUnboundOp(key: string, requestSeq: number) {
  const entries = supersededUnboundByKey.get(key);
  if (!entries) return;
  const next = entries.filter((entry) => entry.requestSeq !== requestSeq);
  if (next.length === 0) {
    supersededUnboundByKey.delete(key);
  } else {
    supersededUnboundByKey.set(key, next);
  }
}

function clearActiveOperations(clientId?: string) {
  for (const [key, op] of activeSpaceNotificationOps.entries()) {
    if (clientId && op.clientId !== clientId) continue;
    if (op.toastTimer !== null) clearTimeout(op.toastTimer);
    if (op.toastShown) toast.dismiss(spaceNotificationToastId(key));
    activeSpaceNotificationOps.delete(key);
  }
  if (!clientId) {
    hydrateSingleFlight.clear();
    railRevisionByClient.clear();
    railSpaceIdsByClient.clear();
    activeRoomNotificationSeq.clear();
    supersededUnboundByKey.clear();
    highestSeenOpIdByKey.clear();
    lastCompletedOpIdByKey.clear();
    return;
  }
  hydrateSingleFlight.clear(clientId);
  railRevisionByClient.delete(clientId);
  railSpaceIdsByClient.delete(clientId);
  const prefix = `${clientId}:`;
  for (const key of activeRoomNotificationSeq.keys()) {
    if (key.startsWith(prefix)) activeRoomNotificationSeq.delete(key);
  }
  for (const key of supersededUnboundByKey.keys()) {
    if (key.startsWith(prefix)) supersededUnboundByKey.delete(key);
  }
  for (const key of highestSeenOpIdByKey.keys()) {
    if (key.startsWith(prefix)) highestSeenOpIdByKey.delete(key);
  }
  for (const key of lastCompletedOpIdByKey.keys()) {
    if (key.startsWith(prefix)) lastCompletedOpIdByKey.delete(key);
  }
}

function omitClientEntries<T>(record: Record<string, T>, clientId: string): Record<string, T> {
  const prefix = `${clientId}:`;
  let changed = false;
  const next: Record<string, T> = {};
  for (const [key, value] of Object.entries(record)) {
    if (key.startsWith(prefix)) {
      changed = true;
      continue;
    }
    next[key] = value;
  }
  return changed ? next : record;
}

function omitKey<T>(record: Record<string, T>, keyToOmit: string): Record<string, T> {
  if (!Object.hasOwn(record, keyToOmit)) return record;
  const next = { ...record };
  delete next[keyToOmit];
  return next;
}

export const useNotificationStore = create<NotificationState>((set, get) => ({
  mentions: [],
  isLoading: false,
  hasInitialized: false,
  error: null,
  roomNotifications: {},
  spaceNotifications: {},
  roomUnread: {},
  spaceUnread: {},
  pendingRoomNotifications: {},
  pendingSpaceNotifications: {},

  reset: () => {
    notificationRequest += 1;
    clearActiveOperations();
    set({
      mentions: [],
      isLoading: false,
      hasInitialized: false,
      error: null,
      roomNotifications: {},
      spaceNotifications: {},
      roomUnread: {},
      spaceUnread: {},
      pendingRoomNotifications: {},
      pendingSpaceNotifications: {},
    });
  },

  clearClient: (clientId) => {
    clearActiveOperations(clientId);
    set((current) => ({
      roomNotifications: omitClientEntries(current.roomNotifications, clientId),
      spaceNotifications: omitClientEntries(current.spaceNotifications, clientId),
      roomUnread: omitClientEntries(current.roomUnread, clientId),
      spaceUnread: omitClientEntries(current.spaceUnread, clientId),
      pendingRoomNotifications: omitClientEntries(current.pendingRoomNotifications, clientId),
      pendingSpaceNotifications: omitClientEntries(current.pendingSpaceNotifications, clientId),
    }));
  },

  hydrate: async (clientId) => {
    if (!clientId) {
      notificationRequest += 1;
      hydrateSingleFlight.clear();
      set({
        isLoading: false,
        hasInitialized: true,
        error: null,
        roomNotifications: {},
        spaceNotifications: {},
        roomUnread: {},
        spaceUnread: {},
      });
      return;
    }

    await hydrateSingleFlight.run(clientId, async () => {
      const generation = workspaceGeneration();
      const request = ++notificationRequest;
      set({ isLoading: true, error: null });
      try {
        const state = await getNotificationState(clientId);
        if (generation !== workspaceGeneration() || request !== notificationRequest) return;
        const roomNotifications = indexRooms(state);
        const spaceNotifications = indexSpaces(state);
        set((current) => {
          const retainedRooms = retainEqualValue(
            current.roomNotifications,
            roomNotifications,
          );
          const retainedSpaces = retainEqualValue(
            current.spaceNotifications,
            spaceNotifications,
          );
          return {
            isLoading: false,
            hasInitialized: true,
            error: null,
            roomNotifications: retainedRooms,
            spaceNotifications: retainedSpaces,
            roomUnread: retainEqualValue(
              current.roomUnread,
              roomNotificationsToUnread(retainedRooms),
            ),
            spaceUnread: retainEqualValue(
              current.spaceUnread,
              spaceNotificationsToUnread(retainedSpaces),
            ),
          };
        });
      } catch (error) {
        if (generation !== workspaceGeneration() || request !== notificationRequest) return;
        set({ isLoading: false, error: String(error) });
      }
    });
  },

  syncState: (state) => {
    notificationRequest += 1;
    const roomNotifications = indexRooms(state);
    const spaceNotifications = indexSpaces(state);
    set((current) => {
      const retainedRooms = retainEqualValue(
        current.roomNotifications,
        roomNotifications,
      );
      const retainedSpaces = retainEqualValue(
        current.spaceNotifications,
        spaceNotifications,
      );
      return {
        hasInitialized: true,
        isLoading: false,
        error: null,
        roomNotifications: retainedRooms,
        spaceNotifications: retainedSpaces,
        roomUnread: retainEqualValue(
          current.roomUnread,
          roomNotificationsToUnread(retainedRooms),
        ),
        spaceUnread: retainEqualValue(
          current.spaceUnread,
          spaceNotificationsToUnread(retainedSpaces),
        ),
      };
    });
  },

  applyRoomUnread: (clientId, roomId, unread, highlights) => {
    const key = roomUnreadKey(clientId, roomId);
    set((state) => {
      const existing = state.roomNotifications[key];
      return {
        roomUnread: {
          ...state.roomUnread,
          [key]: { unread, highlights },
        },
        roomNotifications: existing
          ? {
              ...state.roomNotifications,
              [key]: {
                ...existing,
                unread_count: unread,
                notification_count: unread,
                highlight_count: highlights,
              },
            }
          : state.roomNotifications,
      };
    });
  },

  applySpaceRailNotifications: (
    clientId,
    generation,
    badgeRevision,
    spaceNotifications,
    spaceUnread,
    railSpaceIds,
  ) => {
    if (!spaceNotifications) return;
    const previous = railRevisionByClient.get(clientId);
    if (previous) {
      if (generation < previous.generation) return;
      if (generation === previous.generation && badgeRevision < previous.badgeRevision) return;
      if (generation === previous.generation && badgeRevision === previous.badgeRevision) {
        if (railSpaceIds !== undefined) {
          railSpaceIdsByClient.set(clientId, new Set(railSpaceIds));
        }
        return;
      }
    }
    railRevisionByClient.set(clientId, { generation, badgeRevision });
    if (railSpaceIds !== undefined) {
      railSpaceIdsByClient.set(clientId, new Set(railSpaceIds));
    }

    const knownRailSpaces = railSpaceIdsByClient.get(clientId);

    set((current) => {
      const nextSpaces: Record<string, SpaceNotificationState> = {};
      for (const [key, entry] of Object.entries(current.spaceNotifications)) {
        if (entry.client_id !== clientId) {
          nextSpaces[key] = entry;
        }
      }
      for (const [spaceId, summary] of Object.entries(spaceNotifications)) {
        if (!summary) continue;
        const key = spaceUnreadKey(clientId, spaceId);
        const existing = current.spaceNotifications[key];
        const counts = spaceUnread?.[spaceId];
        const isSuppressed = summary.mode === "Muted" || summary.mode === "Empty";
        const isKnownRailSpace = knownRailSpaces !== undefined && knownRailSpaces.has(spaceId);
        let unreadCount: number;
        let notificationCount: number;
        let highlightCount: number;
        if (isSuppressed) {
          unreadCount = 0;
          notificationCount = 0;
          highlightCount = 0;
        } else if (counts !== undefined) {
          unreadCount = counts.unread;
          notificationCount = counts.unread;
          highlightCount = counts.highlights;
        } else if (spaceUnread !== undefined && isKnownRailSpace) {
          // Rail snapshots omit zero-count spaces from `badges.spaces`.
          unreadCount = 0;
          notificationCount = 0;
          highlightCount = 0;
        } else {
          unreadCount = existing?.unread_count ?? 0;
          notificationCount = existing?.notification_count ?? 0;
          highlightCount = existing?.highlight_count ?? 0;
        }
        nextSpaces[key] = {
          client_id: clientId,
          space_id: spaceId,
          unread_count: unreadCount,
          notification_count: notificationCount,
          highlight_count: highlightCount,
          joined_room_count: summary.joined_room_count,
          notification_mode: summary.mode,
          all_default: summary.all_default,
        };
      }
      const retainedSpaces = retainEqualValue(current.spaceNotifications, nextSpaces);
      return {
        spaceNotifications: retainedSpaces,
        spaceUnread: retainEqualValue(
          current.spaceUnread,
          spaceNotificationsToUnread(retainedSpaces),
        ),
      };
    });
  },

  applySpaceNotificationUpdateProgress: (payload) => {
    const key = spaceUnreadKey(payload.client_id, payload.space_id);
    const lastCompleted = lastCompletedOpIdByKey.get(key) ?? -1;
    if (payload.operation_id <= lastCompleted) return;
    const highestSeen = highestSeenOpIdByKey.get(key) ?? -1;
    if (payload.operation_id < highestSeen) return;

    const activeOp = activeSpaceNotificationOps.get(key);
    if (activeOp) {
      if (activeOp.operationId !== null && payload.operation_id < activeOp.operationId) {
        return;
      }
      if (activeOp.operationId === null) {
        const superseded = supersededUnboundByKey.get(key);
        const supersededIndex = superseded?.findIndex((entry) => entry.mode === payload.mode) ?? -1;
        if (superseded && supersededIndex !== -1) {
          if (payload.done) {
            superseded.splice(supersededIndex, 1);
            if (superseded.length === 0) {
              supersededUnboundByKey.delete(key);
            }
            lastCompletedOpIdByKey.set(key, Math.max(lastCompleted, payload.operation_id));
          }
          highestSeenOpIdByKey.set(key, Math.max(highestSeen, payload.operation_id));
          return;
        }
        if (activeOp.mode !== payload.mode) {
          if (payload.done) {
            lastCompletedOpIdByKey.set(key, Math.max(lastCompleted, payload.operation_id));
          }
          return;
        }
        activeOp.operationId = payload.operation_id;
      }
    }

    highestSeenOpIdByKey.set(key, payload.operation_id);

    if (payload.done) {
      lastCompletedOpIdByKey.set(key, Math.max(lastCompleted, payload.operation_id));
      if (!activeOp) {
        set((current) => ({
          pendingSpaceNotifications: omitKey(current.pendingSpaceNotifications, key),
        }));
        return;
      }
    }

    set((current) => {
      const existing = current.pendingSpaceNotifications[key];
      const nextEntry: PendingSpaceNotificationUpdate = {
        clientId: payload.client_id,
        spaceId: payload.space_id,
        spaceName: activeOp?.spaceName ?? existing?.spaceName ?? payload.space_id,
        mode: payload.mode,
        operationId: payload.operation_id,
        totalRooms: payload.total_rooms,
        completedRooms: payload.completed_rooms,
        failedRooms: payload.failed_rooms,
      };
      return {
        pendingSpaceNotifications: {
          ...current.pendingSpaceNotifications,
          [key]: nextEntry,
        },
      };
    });

    if (activeOp?.toastShown) {
      toast.loading(
        formatSpaceProgressToast(
          activeOp.spaceName,
          payload.completed_rooms,
          payload.total_rooms,
        ),
        { id: spaceNotificationToastId(key) },
      );
    }
  },

  setRoomNotificationSetting: async (clientId, roomId, mode) => {
    const key = roomUnreadKey(clientId, roomId);
    if (get().pendingRoomNotifications[key]) return false;
    const generation = workspaceGeneration();
    const requestSeq = ++roomNotificationRequestSeq;
    activeRoomNotificationSeq.set(key, requestSeq);
    set((current) => ({
      pendingRoomNotifications: {
        ...current.pendingRoomNotifications,
        [key]: true,
      },
    }));
    try {
      await setRoomNotificationSettingBridge(clientId, roomId, mode);
      if (
        workspaceGeneration() !== generation ||
        activeRoomNotificationSeq.get(key) !== requestSeq
      ) {
        return false;
      }
      void Promise.all([
        useRoomStore.getState().fetchRooms(clientId),
        get().hydrate(clientId),
      ]);
      return true;
    } catch (error) {
      if (
        workspaceGeneration() === generation &&
        activeRoomNotificationSeq.get(key) === requestSeq
      ) {
        toast.error(error instanceof Error ? error.message : String(error));
      }
      return false;
    } finally {
      if (activeRoomNotificationSeq.get(key) === requestSeq) {
        activeRoomNotificationSeq.delete(key);
        if (workspaceGeneration() === generation) {
          set((current) => ({
            pendingRoomNotifications: omitKey(current.pendingRoomNotifications, key),
          }));
        }
      }
    }
  },

  setSpaceNotificationSetting: async (clientId, spaceId, spaceName, mode) => {
    const key = spaceUnreadKey(clientId, spaceId);
    const toastId = spaceNotificationToastId(key);
    const generation = workspaceGeneration();
    const requestSeq = ++spaceNotificationRequestSeq;
    const previousOp = activeSpaceNotificationOps.get(key);
    if (previousOp?.toastTimer !== null && previousOp?.toastTimer !== undefined) {
      clearTimeout(previousOp.toastTimer);
    }
    if (previousOp && previousOp.operationId !== null) {
      lastCompletedOpIdByKey.set(
        key,
        Math.max(lastCompletedOpIdByKey.get(key) ?? -1, previousOp.operationId),
      );
    } else if (previousOp) {
      const superseded = supersededUnboundByKey.get(key) ?? [];
      superseded.push({ requestSeq: previousOp.requestSeq, mode: previousOp.mode });
      supersededUnboundByKey.set(key, superseded);
    }
    const toastAlreadyShown = previousOp?.toastShown === true;

    const op: ActiveSpaceNotificationOp = {
      requestSeq,
      clientId,
      spaceId,
      spaceName,
      mode,
      operationId: null,
      toastTimer: null,
      toastShown: toastAlreadyShown,
    };
    activeSpaceNotificationOps.set(key, op);

    set((current) => ({
      pendingSpaceNotifications: {
        ...current.pendingSpaceNotifications,
        [key]: {
          clientId,
          spaceId,
          spaceName,
          mode,
          operationId: null,
          totalRooms: 0,
          completedRooms: 0,
          failedRooms: 0,
        },
      },
    }));

    if (toastAlreadyShown) {
      toast.loading(formatSpaceProgressToast(spaceName, 0, 0), { id: toastId });
    } else {
      op.toastTimer = setTimeout(() => {
        op.toastTimer = null;
        if (
          activeSpaceNotificationOps.get(key)?.requestSeq !== requestSeq
          || workspaceGeneration() !== generation
        ) {
          return;
        }
        op.toastShown = true;
        const pending = get().pendingSpaceNotifications[key];
        toast.loading(
          formatSpaceProgressToast(
            spaceName,
            pending?.completedRooms ?? 0,
            pending?.totalRooms ?? 0,
          ),
          { id: toastId },
        );
      }, SPACE_NOTIFICATION_PROGRESS_TOAST_DELAY_MS);
    }

    const retryAction = {
      label: i18next.t("common.retry", { defaultValue: "Retry" }),
      onClick: () => {
        void get().setSpaceNotificationSetting(clientId, spaceId, spaceName, mode);
      },
    };

    try {
      const result = await setSpaceNotificationSettingBridge(clientId, spaceId, mode);
      removeSupersededUnboundOp(key, requestSeq);
      if (activeSpaceNotificationOps.get(key)?.requestSeq !== requestSeq) {
        return result;
      }
      if (op.toastTimer !== null) {
        clearTimeout(op.toastTimer);
        op.toastTimer = null;
      }
      if (op.operationId !== null) {
        lastCompletedOpIdByKey.set(
          key,
          Math.max(lastCompletedOpIdByKey.get(key) ?? -1, op.operationId),
        );
      }
      activeSpaceNotificationOps.delete(key);
      if (workspaceGeneration() !== generation) {
        if (op.toastShown) toast.dismiss(toastId);
        return result;
      }

      set((current) => ({
        pendingSpaceNotifications: omitKey(current.pendingSpaceNotifications, key),
      }));

      if (result.cancelled) {
        toast.dismiss(toastId);
        return result;
      }

      if (result.total_rooms === 0) {
        toast.info(
          i18next.t("notifications.spaceToast.empty", {
            defaultValue: "No joined rooms in {{name}} to update.",
            name: spaceName,
          }),
          { id: toastId },
        );
        return result;
      }

      if (result.failed_rooms === 0) {
        void Promise.all([
          useRoomStore.getState().fetchRooms(clientId),
          get().hydrate(clientId),
        ]);
        if (result.updated_rooms === 0 && result.unchanged_rooms > 0) {
          toast.success(
            i18next.t("notifications.spaceToast.alreadySet", {
              defaultValue: "{{name}} already uses this setting.",
              name: spaceName,
            }),
            { id: toastId },
          );
        } else {
          toast.success(
            formatSpaceSuccessToast(spaceName, mode, result.updated_rooms),
            { id: toastId },
          );
        }
        return result;
      }

      if (result.updated_rooms > 0) {
        void Promise.all([
          useRoomStore.getState().fetchRooms(clientId),
          get().hydrate(clientId),
        ]);
        toast.warning(
          i18next.t("notifications.spaceToast.partialFailure", {
            defaultValue: "Updated {{updated}} of {{total}} rooms in {{name}} ({{failed}} failed).",
            name: spaceName,
            updated: result.updated_rooms,
            total: result.total_rooms,
            failed: result.failed_rooms,
          }),
          { id: toastId, action: retryAction },
        );
        return result;
      }

      toast.error(
        i18next.t("notifications.spaceToast.allFailed", {
          name: spaceName,
          count: result.failed_rooms,
          defaultValue_one: "Couldn't update notifications for {{name}} ({{count}} room failed).",
          defaultValue_other: "Couldn't update notifications for {{name}} ({{count}} rooms failed).",
        }),
        { id: toastId, action: retryAction },
      );
      return result;
    } catch (error) {
      removeSupersededUnboundOp(key, requestSeq);
      if (activeSpaceNotificationOps.get(key)?.requestSeq !== requestSeq) {
        return null;
      }
      if (op.toastTimer !== null) {
        clearTimeout(op.toastTimer);
        op.toastTimer = null;
      }
      if (op.operationId !== null) {
        lastCompletedOpIdByKey.set(
          key,
          Math.max(lastCompletedOpIdByKey.get(key) ?? -1, op.operationId),
        );
      }
      activeSpaceNotificationOps.delete(key);
      if (workspaceGeneration() !== generation) {
        if (op.toastShown) toast.dismiss(toastId);
        return null;
      }
      set((current) => ({
        pendingSpaceNotifications: omitKey(current.pendingSpaceNotifications, key),
      }));
      toast.error(
        error instanceof Error ? error.message : String(error),
        { id: toastId, action: retryAction },
      );
      return null;
    }
  },
}));
