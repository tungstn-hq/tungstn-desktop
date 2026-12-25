// @vitest-environment happy-dom

import { act, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TimelineEventData } from "@/core/types";
import {
  makeTimelineView,
  useTimelineReadReceiptsStore,
} from "../../state/timeline-read-receipts-store";
import { useReadReceiptPopoverStore } from "../../state/read-receipt-popover-store";
import { sharedPropsEqualForTile } from "./event-tile-model";
import {
  cleanupEventTileFixture,
  createEventTileFixture,
  directChild,
  renderEventTile,
  sharedProps,
  textEvent,
  type EventTileFixture,
} from "./event-tile-test-harness";

const messageContentRenderSpy = vi.fn();

vi.mock("./message-content", async () => {
  const actual = await vi.importActual<typeof import("./message-content")>("./message-content");
  return {
    ...actual,
    MessageContent: (props: Parameters<typeof actual.MessageContent>[0]) => {
      messageContentRenderSpy(props.event.remote_event_id);
      return createElement(actual.MessageContent, props);
    },
  };
});

describe("EventTile read receipt isolation and accessibility", () => {
  let fixture: EventTileFixture;
  const roomView = makeTimelineView("client-1", "!room:example.com");

  beforeEach(() => {
    fixture = createEventTileFixture();
    messageContentRenderSpy.mockReset();
    useReadReceiptPopoverStore.getState().close();
    useTimelineReadReceiptsStore.getState().clearAll();
  });

  afterEach(async () => {
    await cleanupEventTileFixture(fixture);
    useReadReceiptPopoverStore.getState().close();
    useTimelineReadReceiptsStore.getState().clearAll();
  });

  it("eliminates aria-live chatter on EventTile, RedactedEventTile, and StateEventTile and marks receipt slot aria-live=off", async () => {
    const regularEvent = textEvent({ id: "$regular" });
    await act(async () => {
      renderEventTile(fixture.root, { event: regularEvent });
    });

    const regularTile = fixture.container.querySelector<HTMLElement>("li.mx_EventTile")!;
    expect(regularTile.getAttribute("aria-live")).toBeNull();
    expect(regularTile.getAttribute("aria-atomic")).toBeNull();
    const regularSlot = directChild(regularTile, ".mx_ReadReceiptGroup");
    expect(regularSlot?.getAttribute("aria-live")).toBe("off");
    expect(regularSlot?.getAttribute("aria-hidden")).toBeNull();

    const redactedEvent = textEvent({ id: "$redacted", contentType: "Redacted" });
    await act(async () => {
      renderEventTile(fixture.root, { event: redactedEvent });
    });

    const redactedTile = fixture.container.querySelector<HTMLElement>("li.mx_EventTile_redacted")!;
    expect(redactedTile.getAttribute("aria-live")).toBeNull();
    expect(redactedTile.getAttribute("aria-atomic")).toBeNull();
    const redactedSlot = directChild(redactedTile, ".mx_ReadReceiptGroup");
    expect(redactedSlot?.getAttribute("aria-live")).toBe("off");
    expect(redactedSlot?.getAttribute("aria-hidden")).toBeNull();

    const stateEvent: TimelineEventData = {
      ...textEvent({ id: "$state" }),
      content: {
        type: "State",
        state_type: "m.room.topic",
        description: "Topic changed",
      },
    };
    await act(async () => {
      renderEventTile(fixture.root, { event: stateEvent });
    });

    const stateTile = fixture.container.querySelector<HTMLElement>("li.mx_EventTile_info")!;
    expect(stateTile.getAttribute("aria-live")).toBeNull();
    expect(stateTile.getAttribute("aria-atomic")).toBeNull();
    expect(directChild(stateTile, ".mx_ReadReceiptGroup")).toBeNull();
  });

  it("updates ReadReceiptGroup without re-rendering EventTile body and supports RedactedEventTile", async () => {
    const event = textEvent({ id: "$msg-live", senderId: "@alice:example.com" });
    const props = sharedProps();

    await act(async () => {
      renderEventTile(fixture.root, { event, sharedProps: props });
    });

    expect(messageContentRenderSpy).toHaveBeenCalledTimes(1);
    expect(fixture.container.querySelector("[data-read-receipt-trigger]")).toBeNull();

    await act(async () => {
      useTimelineReadReceiptsStore.getState().seedView(roomView, 1, {
        "$msg-live": {
          readers: [{ userId: "@bob:example.com", displayName: "Bob", timestampMs: 1_700_000_000_000 }],
          totalCount: 1,
        },
      });
    });

    expect(fixture.container.querySelector("[data-read-receipt-trigger]")?.getAttribute("aria-label")).toBe("Read by Bob");
    expect(messageContentRenderSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      useTimelineReadReceiptsStore.getState().applyDeltas(roomView, 1, [
        {
          eventId: "$msg-live",
          receipts: {
            readers: [
              { userId: "@bob:example.com", displayName: "Bob", timestampMs: 1_700_000_000_000 },
              { userId: "@carol:example.com", displayName: "Carol", timestampMs: 1_700_000_010_000 },
            ],
            totalCount: 2,
          },
        },
      ]);
    });

    expect(fixture.container.querySelector("[data-read-receipt-trigger]")?.getAttribute("aria-label")).toBe("Read by Bob and Carol");
    expect(messageContentRenderSpy).toHaveBeenCalledTimes(1);

    // Opening the shared ReadReceiptPopoverHost from the tile trigger does not re-render EventTile body.
    const trigger = fixture.container.querySelector<HTMLButtonElement>("[data-read-receipt-trigger]")!;
    await act(async () => {
      trigger.click();
    });
    expect(document.body.querySelectorAll("[data-read-receipt-popover]")).toHaveLength(1);
    expect(document.body.querySelector("[data-read-receipt-popover]")?.textContent).toContain("Carol");
    expect(messageContentRenderSpy).toHaveBeenCalledTimes(1);

    // RedactedEventTile also shows read receipts; StateEventTile does not.
    const redactedEvent = textEvent({ id: "$msg-redacted", contentType: "Redacted", senderId: "@alice:example.com" });
    await act(async () => {
      useTimelineReadReceiptsStore.getState().applyDeltas(roomView, 1, [
        {
          eventId: "$msg-redacted",
          receipts: {
            readers: [{ userId: "@bob:example.com", displayName: "Bob", timestampMs: 1_700_000_000_000 }],
            totalCount: 1,
          },
        },
      ]);
      renderEventTile(fixture.root, { event: redactedEvent, sharedProps: props });
    });

    expect(fixture.container.querySelector("li.mx_EventTile_redacted [data-read-receipt-trigger]")?.getAttribute("aria-label")).toBe("Read by Bob");
  });

  it("detects showReadReceipts and unconfirmedThreadRootId changes in sharedPropsEqualForTile", () => {
    const event = textEvent({ id: "$root" });
    const base = sharedProps();
    const hidden = { ...base, showReadReceipts: false };
    const shown = { ...base, showReadReceipts: true };
    const syntheticRoot = { ...base, unconfirmedThreadRootId: "$root" };
    const otherRoot = { ...base, unconfirmedThreadRootId: "$other" };

    expect(sharedPropsEqualForTile(base, shown, event)).toBe(true);
    expect(sharedPropsEqualForTile(shown, hidden, event)).toBe(false);
    expect(sharedPropsEqualForTile(base, syntheticRoot, event)).toBe(false);
    expect(sharedPropsEqualForTile(base, otherRoot, event)).toBe(true);
  });
});
