import { afterEach, expect, it, vi } from "vitest";
import { openRoomTimeline, openRoomTimelineAroundEvent, openThreadTimeline } from "./timeline";

afterEach(() => vi.unstubAllGlobals());

it("requests ordered items on room and thread opens and accepts the older response", async () => {
  const clientId = "client";
  const roomId = "!recorded:example.org";
  const scope = { kind: "thread", root_event_id: "$root" } as const;
  const dual = {
    initialItems: [], initialEvents: [], subscriptionId: "older-sidecar", generation: 4,
    view: { clientId, roomId, scope: { kind: "room" } },
  };
  const live = vi.fn().mockResolvedValue(dual);
  const focused = vi.fn().mockResolvedValue(dual);
  vi.stubGlobal("window", { electronAPI: { coreCommands: {
    open_room_timeline: live,
    open_room_timeline_around_event: focused,
  } } });

  expect(await openRoomTimeline(clientId, roomId, "$anchor")).toBe(dual);
  expect(live).toHaveBeenLastCalledWith({ clientId, roomId, anchorEventId: "$anchor", itemsOnly: true });
  await openRoomTimeline(clientId, roomId, undefined, { forceRefresh: true });
  expect(live).toHaveBeenLastCalledWith({ clientId, roomId, anchorEventId: null, itemsOnly: true, forceRefresh: true });
  await openThreadTimeline({ clientId, roomId, scope }, 3);
  expect(live).toHaveBeenLastCalledWith({ clientId, roomId, anchorEventId: null, scope, parentGeneration: 3, itemsOnly: true });
  await openRoomTimelineAroundEvent(clientId, roomId, "$target", null, scope, 3);
  expect(focused).toHaveBeenCalledWith({ clientId, roomId, eventId: "$target", numContextEvents: null, scope, parentGeneration: 3, itemsOnly: true });
});
