// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { create } from "zustand";
import { launchRoom, launchSpace } from "@/test/launch-fixtures";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";
import { useClientSyncStatusStore } from "@/stores/client-sync-status-store";
import { preferenceKeys } from "@/core/preferences/preference-keys";
import { traverseHistory } from "./event-navigation";
import { useNavigationStore } from "./navigation-store";
const mocks = vi.hoisted(() => ({ preview: vi.fn(), focus: vi.fn(), readPosition: vi.fn(), startup: "previous", usePreference: vi.fn() }));
vi.mock("@/core/bridge/rooms", () => ({ previewRoomByAddress: mocks.preview }));
vi.mock("@/stores/client-store", () => ({ useClientStore: create(() => ({ activeClientId: "a" })) }));
vi.mock("@/features/timeline", () => ({ cancelTimelinePlacement: vi.fn(), clearTimelineEventFocus: vi.fn(), getTimelineEventFocus: vi.fn(), requestTimelineEventFocus: mocks.focus, readPosition: mocks.readPosition }));
vi.mock("@/hooks/use-preference", async () => {
  const keys = await import("@/core/preferences/preference-keys");
  return {
    preferenceKeys: keys.preferenceKeys,
    usePreference: (...args: unknown[]) => {
      mocks.usePreference(...args);
      return { value: mocks.startup, isLoading: false };
    },
  };
});
import { useNavigationRestoration } from "./use-navigation-restoration";

let root: Root;
let node: HTMLDivElement;
const target = { kind: "room" as const, roomId: "!room:example.org", context: { spaceId: null, otherRooms: true } };
function Host() { useNavigationRestoration(); return null; }
beforeEach(() => {
  node = document.createElement("div"); document.body.append(node); root = createRoot(node);
  mocks.focus.mockReset(); mocks.readPosition.mockReset(); mocks.preview.mockReset(); mocks.usePreference.mockReset(); mocks.startup = "previous";
  useRoomStore.setState({ rooms: [], activeRoomId: null, hasInitialized: false, isLoading: false, error: null });
  useSpaceStore.setState({ spaces: [], roomFilters: [], hasInitialized: false, activeSpaceId: null, activeMetaSpace: null });
  useClientSyncStatusStore.setState({ statuses: {} });
  useNavigationStore.setState({ clientId: "a", entries: [], cursor: -1, pending: { destination: target, automatic: true }, destination: { kind: "inbox" }, revision: 1 });
});
afterEach(async () => { await act(async () => root.unmount()); node.remove(); });
const render = async () => { await act(async () => root.render(<Host />)); };

it("waits for Space filters before restoring a non-DM that moved out of Other rooms", async () => {
  useRoomStore.setState({ rooms: [launchRoom()], hasInitialized: true }); await render();
  expect(useRoomStore.getState().activeRoomId).toBeNull();
  const space = launchSpace();
  await act(async () => useSpaceStore.setState({ hasInitialized: true, spaces: [space], roomFilters: [{ client_id: "a", space_id: space.space_id, room_ids: [target.roomId] }] }));
  expect(useRoomStore.getState().activeRoomId).toBe(target.roomId);
  expect(useSpaceStore.getState().activeSpaceId).toBe(space.space_id);
});

it("restores a DM without waiting on Spaces and preserves the explicit event over saved position", async () => {
  useRoomStore.setState({ rooms: [launchRoom({ is_direct: true })], hasInitialized: true });
  mocks.readPosition.mockReturnValue({ eventId: "$saved", viewportOffset: 30, mode: "history" });
  useNavigationStore.getState().request(target, "$notification"); await render();
  expect(mocks.focus).toHaveBeenCalledExactlyOnceWith("a", target.roomId, "$notification");
  expect(useRoomStore.getState().activeRoomId).toBe(target.roomId);
});

it("retains delayed room intent and honors a later explicit Inbox selection", async () => {
  await render(); expect(useNavigationStore.getState().pending).not.toBeNull();
  await act(async () => useNavigationStore.getState().showInbox());
  await act(async () => useRoomStore.setState({ rooms: [launchRoom({ is_direct: true })], hasInitialized: true }));
  expect(useNavigationStore.getState().destination).toEqual({ kind: "inbox" });
  expect(useRoomStore.getState().activeRoomId).toBeNull();
});

it("ignores a missing-room preview completing after deliberate navigation", async () => {
  let resolve!: (value: { membership: string }) => void;
  mocks.preview.mockReturnValue(new Promise((done) => { resolve = done; }));
  useClientSyncStatusStore.setState({ statuses: { a: { client_id: "a", lifecycle: "Running", last_error: null, room_list: { kind: "Loaded", maximum_number_of_rooms: 0, visible_entry_count: 0 } } } });
  await render(); expect(mocks.preview).toHaveBeenCalledOnce();
  await act(async () => useNavigationStore.getState().request({ kind: "messages" }));
  await act(async () => resolve({ membership: "Left" }));
  expect(useNavigationStore.getState().destination).toEqual({ kind: "messages" });
});

it("applies On startup: Inbox only to the cold-launch request", async () => {
  mocks.startup = "inbox";
  useNavigationStore.setState({ pending: { destination: target, automatic: true, startup: true } });
  await render();
  expect(mocks.usePreference).toHaveBeenCalledWith(preferenceKeys.startupView, "previous");
  expect(useNavigationStore.getState().destination).toEqual({ kind: "inbox" });
  await act(async () => {
    useRoomStore.setState({ rooms: [launchRoom({ is_direct: true })], hasInitialized: true });
    useNavigationStore.setState({ pending: { destination: target, automatic: true, startup: false }, revision: 2 });
  });
  expect(useRoomStore.getState().activeRoomId).toBe(target.roomId);
});

it.each(["inbox", "previous"])("seeds only the resolved %s startup destination after launch notifications are ready", async (preference) => {
  mocks.startup = preference;
  useRoomStore.setState({ rooms: [launchRoom({ is_direct: true })], hasInitialized: true });
  useNavigationStore.setState({ pending: { destination: target, automatic: true, startup: true } });
  function Launch({ ready }: { ready: boolean }) { useNavigationRestoration(ready); return null; }
  await act(async () => root.render(<Launch ready={false} />));
  expect(useNavigationStore.getState().cursor).toBe(-1);
  await act(async () => root.render(<Launch ready />));
  const { entries, cursor, destination } = useNavigationStore.getState();
  expect(destination.kind).toBe(preference === "previous" ? "room" : "inbox");
  expect(entries).toEqual([{ clientId: "a", destination }]);
  expect(cursor).toBe(0);
});

it("records a remembered-room rail selection once and drops the forward branch on a new visit", async () => {
  const space = launchSpace();
  useRoomStore.setState({ rooms: [launchRoom()], hasInitialized: true });
  useSpaceStore.setState({ hasInitialized: true, spaces: [space],
    roomFilters: [{ client_id: "a", space_id: space.space_id, room_ids: [target.roomId] }] });
  useNavigationStore.getState().showInbox();
  await render();
  await act(async () => {
    useSpaceStore.getState().setActiveSpace(space.space_id);
    useRoomStore.getState().setActiveRoom(target.roomId);
  });
  const history = () => useNavigationStore.getState().entries.map(v => v.destination.kind);
  expect(history()).toEqual(["inbox", "room"]);
  await act(async () => useRoomStore.getState().setActiveRoom(target.roomId));
  expect(history()).toEqual(["inbox", "room"]);
  await act(async () => traverseHistory(-1));
  expect(useNavigationStore.getState().cursor).toBe(0);
  await act(async () => {
    useSpaceStore.getState().setActiveOtherRooms();
    useRoomStore.getState().setActiveRoom(null);
  });
  expect(history()).toEqual(["inbox", "otherRooms"]);
});

it("skips an inaccessible room and restores the surviving visit's own offset", async () => {
  const removed = "!left:example.org";
  useSpaceStore.setState({ hasInitialized: true });
  useRoomStore.setState({ rooms: [launchRoom(), launchRoom({ room_id: removed, membership: "Left" })], hasInitialized: true });
  const position = { version: 1 as const, eventId: "$then", viewportOffset: -42, mode: "history" as const, latestTimestamp: 4 };
  useNavigationStore.setState({ pending: null, cursor: 2, entries: [
    { clientId: "a", destination: target, position },
    { clientId: "a", destination: { ...target, roomId: removed } },
    { clientId: "a", destination: { kind: "inbox" } },
  ] });
  mocks.readPosition.mockReturnValue({ ...position, eventId: "$now" });
  await render();
  await act(async () => traverseHistory(-1));
  expect(useRoomStore.getState().activeRoomId).toBe(target.roomId);
  expect(mocks.focus).toHaveBeenCalledExactlyOnceWith("a", target.roomId, "$then", -42, false);
  expect(useNavigationStore.getState().cursor).toBe(0);
  expect(useNavigationStore.getState().entries).toHaveLength(2);
});
