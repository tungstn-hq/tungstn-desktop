import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ClientSyncStatus } from "@/core/types";

const bridgeMocks = vi.hoisted(() => ({
  getClientSyncStatus: vi.fn(),
}));

vi.mock("@/core/bridge/sync", () => ({
  getClientSyncStatus: bridgeMocks.getClientSyncStatus,
}));

import {
  roomListLoaded,
  roomListNotLoaded,
  selectClientSyncStatus,
  syncError,
  syncOffline,
  syncRecovering,
  useClientSyncStatusStore,
} from "./client-sync-status-store";

function status(overrides: Partial<ClientSyncStatus> = {}): ClientSyncStatus {
  return {
    client_id: "client",
    lifecycle: "Running",
    room_list: {
      kind: "NotLoaded",
    },
    last_error: null,
    ...overrides,
  };
}

beforeEach(() => {
  useClientSyncStatusStore.getState().reset();
  bridgeMocks.getClientSyncStatus.mockReset();
});

describe("client sync status store", () => {
  it("stores live status events by client id", () => {
    const liveStatus = status({
      room_list: {
        kind: "Loaded",
        maximum_number_of_rooms: 12,
        visible_entry_count: 4,
      },
    });

    useClientSyncStatusStore.getState().applyClientSyncStatus(liveStatus);

    expect(
      selectClientSyncStatus("client")(useClientSyncStatusStore.getState()),
    ).toEqual(liveStatus);
    expect(roomListLoaded(liveStatus)).toBe(true);
  });

  it("loads a snapshot when a status event was missed", async () => {
    const snapshot = status({
      lifecycle: "Recovering",
      room_list: {
        kind: "Loaded",
        maximum_number_of_rooms: null,
        visible_entry_count: 0,
      },
    });
    bridgeMocks.getClientSyncStatus.mockResolvedValue(snapshot);

    await expect(
      useClientSyncStatusStore.getState().loadClientSyncStatus("client"),
    ).resolves.toEqual(snapshot);

    expect(useClientSyncStatusStore.getState().statuses.client).toEqual(snapshot);
    expect(roomListLoaded(selectClientSyncStatus("client")(useClientSyncStatusStore.getState()))).toBe(true);
    expect(syncRecovering(snapshot)).toBe(true);
  });

  it("keeps status empty when a snapshot load fails", async () => {
    bridgeMocks.getClientSyncStatus.mockRejectedValue(new Error("offline"));

    await expect(
      useClientSyncStatusStore.getState().loadClientSyncStatus("client"),
    ).resolves.toBeNull();

    expect(useClientSyncStatusStore.getState().statuses.client).toBeUndefined();
  });

  it("derives not-loaded, offline, and error states", () => {
    const offlineStatus = status({ lifecycle: "Offline" });
    const errorStatus = status({ lifecycle: "Error" });

    expect(roomListNotLoaded(offlineStatus)).toBe(true);
    expect(syncOffline(offlineStatus)).toBe(true);
    expect(syncError(errorStatus)).toBe(true);
  });
});
