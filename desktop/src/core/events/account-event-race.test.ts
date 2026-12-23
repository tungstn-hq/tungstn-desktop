// @vitest-environment happy-dom
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ callback: null as null | ((event: unknown) => void) }));
vi.mock("@/core/bridge/events", () => ({ onCoreEvent: (callback: (event: unknown) => void) => { mocks.callback = callback; return () => undefined; } }));
vi.mock("@/features/timeline/state/timeline-store-access", () => ({
  clearAllTimelines: () => undefined,
  useTimelineCoreEventActions: () => ({ applyDiffs: vi.fn(), resyncOpenTimelines: vi.fn(), retryFailedMessagesForOpenTimelines: vi.fn(), syncLocalMessageTimeoutsForOpenTimelines: vi.fn() }),
}));
vi.mock("@/hooks/use-preference", () => ({
  preferenceKeys: new Proxy({}, { get: (_target, key) => key === "accountRepairParticipation" ? () => "repair" : String(key) }),
  usePreference: () => ({ value: false, setValue: vi.fn(), isLoading: false }),
}));
import { useCoreEvents } from "@/core/events/use-core-events";
import { useClientStore } from "@/stores/client-store";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";
import { useNotificationStore } from "@/stores/notification-store";
import { useClientSyncStatusStore } from "@/stores/client-sync-status-store";
import { useIgnoredUsersStore } from "@/stores/ignored-users-store";
import { launchRoom } from "@/test/launch-fixtures";
function Host() { useCoreEvents(); return null; }

it("rejects an outgoing account callback between account switch and effect cleanup", async () => {
  useClientStore.setState({ clientIds: ["a", "b"], activeClientId: "a", refreshMyProfile: vi.fn() });
  useRoomStore.setState({ rooms: [], fetchRooms: vi.fn() });
  useSpaceStore.setState({ fetchSpaces: vi.fn() });
  useNotificationStore.setState({ hydrate: vi.fn() });
  useClientSyncStatusStore.setState({ loadClientSyncStatus: vi.fn() });
  useIgnoredUsersStore.setState({ fetchIgnoredUsers: vi.fn() });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(createElement(Host)); });
    const oldCallback = mocks.callback!;
    await act(async () => {
      void useClientStore.getState().switchAccount("b");
      oldCallback({ domain: "RoomListEntryUpdated", payload: { room: launchRoom({ client_id: "a", display_name: "A secret" }) } });
      useRoomStore.getState().upsertRoom(launchRoom({ client_id: "b", display_name: "B room" }));
    });
    expect(useRoomStore.getState().rooms.map((room) => room.client_id)).toEqual(["b"]);
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});
