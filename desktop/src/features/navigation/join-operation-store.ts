import i18next from "i18next";
import { create } from "zustand";
import * as roomBridge from "@/core/bridge/rooms";
import type { RoomAccessPreview, RoomJoinProgress } from "@/core/types";
import { RoomType } from "@/core/types";
import { draftKey, useDraftStore } from "@/features/timeline";
import { classifyRoomJoinError, isRoomJoinCancelledError } from "@/lib/room-join";
import { registerAccountStateCleanup } from "@/stores/account-renderer-state";
import { useClientStore } from "@/stores/client-store";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";
import {
  findHydratedTargetInStores,
  focusHydratedTarget,
  hydrateJoinedTarget,
  type HydratedJoinedTarget,
} from "./join-hydration";
import {
  applyProgressToJoinJobs,
  createJoinOperationJob,
  findDuplicateRunningJoinJob,
  shouldAutoNavigateAfterJoin,
  type JoinNavigationOrigin,
  type JoinOperationJob,
} from "./join-operation-model";

const KNOCK_SUCCESS_DISMISS_MS = 5_000;
const JOIN_SUCCESS_DISMISS_MS = 10_000;

export interface StartJoinParams {
  clientId: string;
  address: string;
  preview?: RoomAccessPreview | null;
  waitTimeoutMs?: number;
}

export interface StartAcceptInviteParams {
  clientId: string;
  address: string;
  preview: RoomAccessPreview;
  waitTimeoutMs?: number;
}

export interface StartKnockParams {
  clientId: string;
  address: string;
  preview?: RoomAccessPreview | null;
  reason?: string | null;
}

interface JoinOperationState {
  jobs: JoinOperationJob[];
  startJoin: (params: StartJoinParams) => string;
  startAcceptInvite: (params: StartAcceptInviteParams) => string;
  startKnock: (params: StartKnockParams) => string;
  cancelJoin: (operationId: string) => Promise<void>;
  retryJoin: (operationId: string) => string | null;
  dismissJob: (operationId: string) => void;
  openJoinedTarget: (operationId: string) => void;
  applyProgress: (progress: RoomJoinProgress) => void;
  clearClient: (clientId: string) => void;
  reset: () => void;
}

let fallbackOperationCounter = 0;
const abortControllers = new Map<string, AbortController>();
const cancelledOperationIds = new Set<string>();
const autoDismissTimers = new Map<string, ReturnType<typeof setTimeout>>();
const hydratedTargets = new Map<string, HydratedJoinedTarget>();

function createOperationId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  fallbackOperationCounter += 1;
  return `join-op-${Date.now()}-${fallbackOperationCounter}`;
}

function captureJoinOrigin(clientId: string): JoinNavigationOrigin {
  const roomState = useRoomStore.getState();
  const spaceState = useSpaceStore.getState();
  return {
    clientId,
    activeRoomId: roomState.activeRoomId,
    activeSpaceId: spaceState.activeSpaceId,
    activeMetaSpace: spaceState.activeMetaSpace,
  };
}

function clearOperationResources(operationId: string): void {
  const timer = autoDismissTimers.get(operationId);
  if (timer !== undefined) {
    clearTimeout(timer);
    autoDismissTimers.delete(operationId);
  }
  const controller = abortControllers.get(operationId);
  if (controller) {
    abortControllers.delete(operationId);
  }
  hydratedTargets.delete(operationId);
}

function readOriginDraftState(clientId: string, roomId: string | null): { text: string; hasReply: boolean } {
  if (!roomId) return { text: "", hasReply: false };
  const entry = useDraftStore.getState().entries[draftKey(clientId, roomId)];
  return {
    text: entry?.draft.text ?? "",
    hasReply: entry?.draft.reply !== null && entry?.draft.reply !== undefined,
  };
}

export const useJoinOperationStore = create<JoinOperationState>((set, get) => {
  const updateJob = (
    operationId: string,
    updater: (job: JoinOperationJob) => JoinOperationJob,
  ) => {
    set((state) => {
      let changed = false;
      const jobs = state.jobs.map((job) => {
        if (job.operationId !== operationId) return job;
        const next = updater(job);
        if (next !== job) changed = true;
        return next;
      });
      return changed ? { jobs } : state;
    });
  };

  const removeJob = (operationId: string) => {
    clearOperationResources(operationId);
    set((state) => {
      if (!state.jobs.some((job) => job.operationId === operationId)) return state;
      return {
        jobs: state.jobs.filter((job) => job.operationId !== operationId),
      };
    });
  };

  const scheduleAutoDismiss = (operationId: string, delayMs: number) => {
    const existing = autoDismissTimers.get(operationId);
    if (existing !== undefined) clearTimeout(existing);
    const timer = setTimeout(() => {
      autoDismissTimers.delete(operationId);
      removeJob(operationId);
    }, delayMs);
    autoDismissTimers.set(operationId, timer);
  };

  const finishHydratedJoin = async (
    operationId: string,
    clientId: string,
    joinedRoomId: string,
    preview: RoomAccessPreview | null,
    controller: AbortController,
    waitTimeoutMs?: number,
  ) => {
    if (cancelledOperationIds.has(operationId) || controller.signal.aborted) {
      cancelledOperationIds.delete(operationId);
      removeJob(operationId);
      return;
    }

    updateJob(operationId, (job) => ({
      ...job,
      roomId: joinedRoomId,
      phase: "syncing_room",
    }));

    const hydrated = await hydrateJoinedTarget({
      clientId,
      joinedRoomId,
      preview,
      signal: controller.signal,
      waitTimeoutMs,
      onWaitingForSync: (roomId) => {
        if (cancelledOperationIds.has(operationId)) return;
        updateJob(operationId, (job) => ({
          ...job,
          roomId,
          phase: "syncing_room",
        }));
      },
    });

    if (cancelledOperationIds.has(operationId) || hydrated.kind === "cancelled") {
      cancelledOperationIds.delete(operationId);
      removeJob(operationId);
      return;
    }

    if (hydrated.kind === "timeout") {
      abortControllers.delete(operationId);
      updateJob(operationId, (job) => ({
        ...job,
        status: "error",
        finishedAt: Date.now(),
        errorCategory: "timeout",
        errorMessage: i18next.t("roomJoin.errors.syncTimeout", {
          defaultValue: "Joined, but syncing took too long. Retry or open it from the sidebar once sync catches up.",
        }),
      }));
      return;
    }

    abortControllers.delete(operationId);
    const currentJob = get().jobs.find((job) => job.operationId === operationId);
    if (!currentJob) return;

    const currentRoomState = useRoomStore.getState();
    const currentSpaceState = useSpaceStore.getState();
    const activeClientId = useClientStore.getState().activeClientId;
    const originDraft = readOriginDraftState(currentJob.clientId, currentJob.origin.activeRoomId);
    const autoNavigate = shouldAutoNavigateAfterJoin(currentJob, {
      activeClientId,
      activeRoomId: currentRoomState.activeRoomId,
      activeSpaceId: currentSpaceState.activeSpaceId,
      activeMetaSpace: currentSpaceState.activeMetaSpace,
      originDraftText: originDraft.text,
      originHasReply: originDraft.hasReply,
    });

    if (autoNavigate) {
      removeJob(operationId);
      focusHydratedTarget(hydrated);
      return;
    }

    hydratedTargets.set(operationId, hydrated);
    const hydratedTargetId = hydrated.kind === "space" ? hydrated.spaceId : hydrated.roomId;
    updateJob(operationId, (job) => ({
      ...job,
      status: "succeeded",
      finishedAt: Date.now(),
      roomId: hydratedTargetId,
      displayName: hydrated.displayName && hydrated.displayName !== hydratedTargetId
        ? hydrated.displayName
        : job.displayName,
      avatarUrl: hydrated.avatarUrl ?? job.avatarUrl,
      roomType: hydrated.kind === "space" ? RoomType.Space : hydrated.roomType,
      isDirect: hydrated.kind === "room" ? hydrated.isDirect : false,
    }));
    scheduleAutoDismiss(operationId, JOIN_SUCCESS_DISMISS_MS);
  };

  const handleJoinFailure = (operationId: string, error: unknown) => {
    abortControllers.delete(operationId);
    if (cancelledOperationIds.has(operationId) || isRoomJoinCancelledError(error)) {
      cancelledOperationIds.delete(operationId);
      removeJob(operationId);
      return;
    }

    const currentJob = get().jobs.find((job) => job.operationId === operationId);
    if (!currentJob) return;

    const descriptor = classifyRoomJoinError(error, currentJob.serverName, "join");
    updateJob(operationId, (job) => ({
      ...job,
      status: "error",
      finishedAt: Date.now(),
      errorCategory: descriptor.category,
      errorMessage: descriptor.message,
    }));
  };

  return {
    jobs: [],

    startJoin: ({ clientId, address, preview = null, waitTimeoutMs }) => {
      const normalizedAddress = address.trim();
      const duplicate = findDuplicateRunningJoinJob(get().jobs, clientId, normalizedAddress, "join");
      if (duplicate) return duplicate.operationId;

      const operationId = createOperationId();
      const controller = new AbortController();
      abortControllers.set(operationId, controller);

      const job = createJoinOperationJob({
        operationId,
        clientId,
        address: normalizedAddress,
        kind: "join",
        preview,
        origin: captureJoinOrigin(clientId),
      });

      set((state) => ({ jobs: [...state.jobs, job] }));

      void (async () => {
        try {
          const joinedRoomId = await roomBridge.joinRoomByAddress(
            normalizedAddress,
            clientId,
            operationId,
          );
          await finishHydratedJoin(
            operationId,
            clientId,
            joinedRoomId,
            preview,
            controller,
            waitTimeoutMs,
          );
        } catch (error) {
          handleJoinFailure(operationId, error);
        }
      })();

      return operationId;
    },

    startAcceptInvite: ({ clientId, address, preview, waitTimeoutMs }) => {
      const normalizedAddress = address.trim();
      const duplicate = findDuplicateRunningJoinJob(
        get().jobs,
        clientId,
        normalizedAddress,
        "accept-invite",
      );
      if (duplicate) return duplicate.operationId;

      const operationId = createOperationId();
      const controller = new AbortController();
      abortControllers.set(operationId, controller);

      const job = createJoinOperationJob({
        operationId,
        clientId,
        address: normalizedAddress,
        kind: "accept-invite",
        preview,
        origin: captureJoinOrigin(clientId),
      });

      set((state) => ({ jobs: [...state.jobs, job] }));

      void (async () => {
        try {
          await roomBridge.acceptInvite(clientId, preview.room_id);
          await finishHydratedJoin(
            operationId,
            clientId,
            preview.room_id,
            preview,
            controller,
            waitTimeoutMs,
          );
        } catch (error) {
          handleJoinFailure(operationId, error);
        }
      })();

      return operationId;
    },

    startKnock: ({ clientId, address, preview = null, reason = null }) => {
      const normalizedAddress = address.trim();
      const duplicate = findDuplicateRunningJoinJob(get().jobs, clientId, normalizedAddress, "knock");
      if (duplicate) return duplicate.operationId;

      const operationId = createOperationId();
      const controller = new AbortController();
      abortControllers.set(operationId, controller);

      const job = createJoinOperationJob({
        operationId,
        clientId,
        address: normalizedAddress,
        kind: "knock",
        preview,
        knockReason: reason ?? null,
        origin: captureJoinOrigin(clientId),
      });

      set((state) => ({ jobs: [...state.jobs, job] }));

      void (async () => {
        try {
          const knockedRoomId = await roomBridge.knockRoomByAddress(
            normalizedAddress,
            clientId,
            reason ?? null,
          );
          abortControllers.delete(operationId);
          if (cancelledOperationIds.has(operationId)) {
            cancelledOperationIds.delete(operationId);
            removeJob(operationId);
            return;
          }
          updateJob(operationId, (existing) => ({
            ...existing,
            status: "succeeded",
            finishedAt: Date.now(),
            roomId: knockedRoomId || existing.roomId,
          }));
          scheduleAutoDismiss(operationId, KNOCK_SUCCESS_DISMISS_MS);
        } catch (error) {
          handleJoinFailure(operationId, error);
        }
      })();

      return operationId;
    },

    cancelJoin: async (operationId) => {
      const job = get().jobs.find((candidate) => candidate.operationId === operationId);
      cancelledOperationIds.add(operationId);
      abortControllers.get(operationId)?.abort();
      removeJob(operationId);

      if (job?.kind === "join") {
        await roomBridge.cancelRoomJoin(operationId).catch(() => undefined);
      }
    },

    retryJoin: (operationId) => {
      const job = get().jobs.find((candidate) => candidate.operationId === operationId);
      if (!job) return null;

      removeJob(operationId);

      if (job.kind === "accept-invite" && job.preview) {
        return get().startAcceptInvite({
          clientId: job.clientId,
          address: job.address,
          preview: job.preview,
        });
      }
      if (job.kind === "knock") {
        return get().startKnock({
          clientId: job.clientId,
          address: job.address,
          preview: job.preview,
          reason: job.knockReason,
        });
      }
      return get().startJoin({
        clientId: job.clientId,
        address: job.address,
        preview: job.preview,
      });
    },

    dismissJob: (operationId) => {
      removeJob(operationId);
    },

    openJoinedTarget: (operationId) => {
      const job = get().jobs.find((candidate) => candidate.operationId === operationId);
      const hydrated = hydratedTargets.get(operationId);
      if (!job || !hydrated) {
        removeJob(operationId);
        return;
      }

      const targetId = hydrated.kind === "space" ? hydrated.spaceId : hydrated.roomId;
      removeJob(operationId);

      if (useClientStore.getState().activeClientId !== job.clientId) return;

      const inActiveStore = findHydratedTargetInStores(job.clientId, targetId, job.preview);
      if (inActiveStore) {
        focusHydratedTarget(inActiveStore);
        return;
      }

      void hydrateJoinedTarget({
        clientId: job.clientId,
        joinedRoomId: targetId,
        preview: job.preview,
      }).then((resolved) => {
        if (useClientStore.getState().activeClientId !== job.clientId) return;
        if (resolved.kind === "room" || resolved.kind === "space") {
          focusHydratedTarget(resolved);
        } else {
          focusHydratedTarget(hydrated);
        }
      });
    },

    applyProgress: (progress) => {
      if (cancelledOperationIds.has(progress.operationId)) return;
      set((state) => {
        const nextJobs = applyProgressToJoinJobs(state.jobs, progress);
        if (nextJobs.every((job, index) => job === state.jobs[index])) return state;
        return { jobs: nextJobs };
      });
    },

    clearClient: (clientId) => {
      const clientJobs = get().jobs.filter((job) => job.clientId === clientId);
      for (const job of clientJobs) {
        cancelledOperationIds.add(job.operationId);
        abortControllers.get(job.operationId)?.abort();
        clearOperationResources(job.operationId);
        if (job.kind === "join" && job.status === "running") {
          void roomBridge.cancelRoomJoin(job.operationId).catch(() => undefined);
        }
      }
      set((state) => ({
        jobs: state.jobs.filter((job) => job.clientId !== clientId),
      }));
    },

    reset: () => {
      for (const controller of abortControllers.values()) {
        controller.abort();
      }
      for (const timer of autoDismissTimers.values()) {
        clearTimeout(timer);
      }
      abortControllers.clear();
      cancelledOperationIds.clear();
      autoDismissTimers.clear();
      hydratedTargets.clear();
      set({ jobs: [] });
    },
  };
});

registerAccountStateCleanup((retiredClientIds, clearAll) => {
  if (clearAll) {
    useJoinOperationStore.getState().reset();
    return;
  }
  for (const clientId of retiredClientIds) {
    useJoinOperationStore.getState().clearClient(clientId);
  }
});
