// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppEvent, SpaceRailSnapshot } from "@/core/types";
import { invalidateWorkspace } from "@/stores/workspace-generation";
import { useRoomOrderStore } from "@/stores/room-order-store";
import { useSpaceRailHierarchy } from "./use-space-rail-hierarchy";

const bridge = vi.hoisted(() => ({
  read: vi.fn<(id: string, legacy: string[]) => Promise<SpaceRailSnapshot>>(),
  listen: vi.fn<(cb: (event: AppEvent) => void) => () => void>(),
}));
vi.mock("@/core/bridge/events", () => ({ onCoreEvent: bridge.listen }));
// Matrix discovery and Contents commands are deliberately absent.
vi.mock("@/core/bridge/spaces", () => ({ getSpaceRailSnapshot: bridge.read }));

function snapshot(client_id: string, generation: number, revision: number): SpaceRailSnapshot {
  return {client_id, generation, revision, groups: [], provisional_parents: [], badge_snapshot: {
    client_id, generation, revision, badges: { home: { unread: 0, highlights: 0 }, other_rooms: { unread: 0, highlights: 0 },
      has_other_rooms: false, spaces: {}, folders: {} },
  }};
}
function pendingRead() {
  let resolve!: (value: SpaceRailSnapshot) => void;
  const promise = new Promise<SpaceRailSnapshot>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("native rail subscription", () => {
  let root: Root;
  let latest: SpaceRailSnapshot | null;
  let listener: (event: AppEvent) => void;
  function Harness({ id }: { id: string }) { latest = useSpaceRailHierarchy(id); return null; }
  const show = (id: string) => act(async () => root.render(createElement(Harness, {id})));
  const send = (event: AppEvent) => act(async () => listener(event));
  const update = (next: SpaceRailSnapshot) => send({domain: "SpaceRailUpdated", payload: next});

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    useRoomOrderStore.setState({spaceOrderByAccount: {}, hasHydrated: true});
    bridge.read.mockReset();
    bridge.listen.mockReset().mockImplementation((cb) => { listener = cb; return () => {}; });
    root = createRoot(document.createElement("div"));
  });
  afterEach(async () => { await act(async () => root.unmount()); });

  it("accepts full replays across missed revisions with independent badge revisions", async () => {
    const initial = snapshot("a", 2, 0);
    useRoomOrderStore.setState({spaceOrderByAccount: {a: ["previous-order"]}});
    bridge.read.mockResolvedValue(initial);
    await show("a");
    expect(bridge.read).toHaveBeenCalledWith("a", ["previous-order"]);
    const newer = snapshot("a",2,7);
    await send({domain:"SpaceRailBadgesUpdated",payload:newer.badge_snapshot});
    expect(latest?.groups).toBe(initial.groups);
    expect(latest?.revision).toBe(0);
    await send({domain:"ResyncNeeded",payload:{missed_events:3}});
    await update(snapshot("a",2,5));
    expect(latest?.revision).toBe(5);
    expect(latest?.badge_snapshot.revision).toBe(7);
    await update(snapshot("a",2,1));
    await update(snapshot("b",3,8));
    expect(latest?.revision).toBe(5);
    expect(bridge.read).toHaveBeenCalledTimes(1);
  });

  it("recovers through a native full replay after an initial command failure", async () => {
    bridge.read.mockRejectedValue(new Error("sidecar restarting"));
    await show("a");
    expect(latest).toBeNull();
    await update(snapshot("a",3,2));
    expect(latest?.generation).toBe(3);
    expect(bridge.read).toHaveBeenCalledTimes(1);
  });

  it("keeps a newer generation that races the attach response", async () => {
    const initial = pendingRead();
    bridge.read.mockReturnValue(initial.promise);
    await show("a");
    await update(snapshot("a", 8, 1));
    await act(async () => { initial.resolve(snapshot("a", 4, 10)); });
    expect(latest?.generation).toBe(8);
    await update(snapshot("a",4,12));
    expect(latest?.revision).toBe(1);
  });

  it("merges concurrent attach and replay revisions for both groups and badges", async () => {
    const read = pendingRead();
    bridge.read.mockReturnValue(read.promise);
    await show("a");
    const replay = snapshot("a", 8, 1);
    replay.badge_snapshot.revision = 4;
    await update(replay);
    await act(async () => { read.resolve(snapshot("a", 8, 1)); });
    expect(latest?.revision).toBe(1);
    expect(latest?.badge_snapshot.revision).toBe(4);
  });

  it("drops outgoing account, workspace and same-ID runtime results", async () => {
    const pending = pendingRead();
    bridge.read.mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(snapshot("b",5,0)).mockResolvedValueOnce(snapshot("a",7,0))
      .mockResolvedValueOnce(snapshot("a", 9, 0));
    await show("a");
    const oldListener = listener;
    await show("b");
    await act(async () => { pending.resolve(snapshot("a",3,3)); oldListener({domain:"SpaceRailUpdated",payload:snapshot("a",3,4)}); });
    expect(latest?.client_id).toBe("b");
    await act(async () => { invalidateWorkspace(); root.render(createElement(Harness,{id:"a"})); });
    await send({domain:"ClientRemoved",payload:{client_id:"a"}});
    await update(snapshot("a",7,15));
    expect(latest).toBeNull();
    await send({domain:"ClientAdded",payload:{client_id:"a"}});
    await update(snapshot("a",7,18));
    expect(latest?.generation).toBe(9);
  });
});
