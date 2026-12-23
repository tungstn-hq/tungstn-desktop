import { workspaceGeneration } from "./workspace-generation";
import { create } from "zustand";
import { getClientSyncStatus } from "@/core/bridge/sync";
import type { ClientSyncStatus } from "@/core/types";

interface ClientSyncStatusState {
  statuses: Record<string, ClientSyncStatus | undefined>;
  loadClientSyncStatus: (clientId: string) => Promise<ClientSyncStatus | null>;
  applyClientSyncStatus: (status: ClientSyncStatus) => void;
  clearClientSyncStatus: (clientId: string) => void;
  reset: () => void;
}

const pendingLoads = new Map<string, Promise<ClientSyncStatus>>();

export const useClientSyncStatusStore = create<ClientSyncStatusState>((set, get) => ({
  statuses: {},

  loadClientSyncStatus: async (clientId) => {
    const generation = workspaceGeneration();
    const previous = get().statuses[clientId];
    let request = pendingLoads.get(clientId);
    if (!request) {
      request = getClientSyncStatus(clientId);
      pendingLoads.set(clientId, request);
    }

    try {
      const status = await request;
      if (generation !== workspaceGeneration() || pendingLoads.get(clientId) !== request) return null;
      if (get().statuses[clientId] === previous) get().applyClientSyncStatus(status);
      return status;
    } catch {
      return null;
    } finally {
      if (pendingLoads.get(clientId) === request) {
        pendingLoads.delete(clientId);
      }
    }
  },

  applyClientSyncStatus: (status) => {
    set((state) => ({
      statuses: {
        ...state.statuses,
        [status.client_id]: status,
      },
    }));
  },

  clearClientSyncStatus: (clientId) => {
    pendingLoads.delete(clientId);
    set((state) => {
      if (!(clientId in state.statuses)) return state;
      const { [clientId]: _removed, ...statuses } = state.statuses;
      return { statuses };
    });
  },

  reset: () => {
    pendingLoads.clear();
    set({ statuses: {} });
  },
}));

export function selectClientSyncStatus(clientId: string | null | undefined) {
  return (state: ClientSyncStatusState) =>
    clientId ? state.statuses[clientId] ?? null : null;
}

export function roomListLoaded(status: ClientSyncStatus | null | undefined): boolean {
  return status?.room_list.kind === "Loaded";
}

export function roomListNotLoaded(status: ClientSyncStatus | null | undefined): boolean {
  return status?.room_list.kind === "NotLoaded";
}

export function syncRecovering(status: ClientSyncStatus | null | undefined): boolean {
  return status?.lifecycle === "Recovering";
}

export function syncOffline(status: ClientSyncStatus | null | undefined): boolean {
  return status?.lifecycle === "Offline";
}

export function syncError(status: ClientSyncStatus | null | undefined): boolean {
  return status?.lifecycle === "Error";
}

export function resetClientSyncStatuses(): void {
  useClientSyncStatusStore.getState().reset();
}
