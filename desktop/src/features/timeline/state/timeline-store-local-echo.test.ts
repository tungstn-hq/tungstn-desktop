import { beforeEach, describe, expect, it } from "vitest";
import type { TimelineItemData } from "@/core/types";
import { createTimelineWindowState } from "./timeline-window-controller";
import {
  bridgeMocks,
  dateDivider,
  itemIds,
  setupTimelineStoreTest,
  textEvent,
  timelineFromEvents,
  timelineItemsFromIds,
  timelineStart,
  timelineWithWindow,
} from "./timeline-store-test-harness";
import { timelineRoomKey, useTimelineStore } from "./timeline-store";

beforeEach(setupTimelineStoreTest);

describe("timeline local echo identity", () => {
  it("keeps live appends visible when the active window starts with virtual rows", () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    const currentItems: TimelineItemData[] = [
      timelineStart("timeline-start"),
      dateDivider("date:today"),
      ...timelineItemsFromIds(["$first", "$second"]),
    ];
    const localEcho = textEvent("$local:txn-1", "Sending", "new message");
    localEcho.timeline_item_id = "sdk-item-local";
    const remoteEcho = textEvent("$remote-1", "Synced", "new message");
    remoteEcho.timeline_item_id = "sdk-item-local";

    useTimelineStore.setState({
      timelines: {
        [key]: timelineWithWindow({
          items: currentItems,
          window: createTimelineWindowState({ items: currentItems, hitStart: true, hitEnd: true }),
          hitStart: true,
          hitEnd: true,
        }),
      },
    });

    useTimelineStore.getState().applyDiffs("client-1", "!room:example.com", [{
      op: "PushBack",
      value: { type: "Event", event: localEcho },
    }]);

    expect(itemIds(useTimelineStore.getState().timelines[key]?.window.activeItems)).toEqual([
      "timeline-start",
      "date:today",
      "$first",
      "$second",
      "$local:txn-1",
    ]);

    useTimelineStore.getState().applyDiffs("client-1", "!room:example.com", [{
      op: "Set",
      index: currentItems.length,
      value: { type: "Event", event: remoteEcho },
    }]);

    expect(itemIds(useTimelineStore.getState().timelines[key]?.window.activeItems)).toEqual([
      "timeline-start",
      "date:today",
      "$first",
      "$second",
      "$remote-1",
    ]);
  });

  it("retries failed local echoes by transaction id after the SDK item has a remote event id", async () => {
    bridgeMocks.retryLocalMessage.mockResolvedValue(undefined);
    const failed = textEvent("$event-after-send", { Error: { message: "Failed to send" } }, "failed");
    failed.timeline_item_id = "sdk-item-1";
    failed.remote_event_id = "$event-after-send";
    failed.transaction_id = "txn-after-send";
    failed.is_remote = false;
    failed.local_send_state = { Error: { message: "Failed to send" } };
    useTimelineStore.setState({
      timelines: {
        [timelineRoomKey("client-1", "!room:example.com")]: {
          ...timelineFromEvents([failed]),
        },
      },
    });

    await useTimelineStore.getState().retryFailedMessagesForOpenTimelines();

    expect(bridgeMocks.retryLocalMessage).toHaveBeenCalledWith(
      "client-1",
      "!room:example.com",
      "txn-after-send",
    );
  });
});
