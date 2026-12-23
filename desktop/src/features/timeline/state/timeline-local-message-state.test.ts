import { describe, expect, it } from "vitest";
import type { TimelineEventData, TimelineItemData } from "@/core/types";
import {
  isOutstandingLocalMessage,
  markLocalMessageRetryFailed,
  markLocalMessageRetrySending,
  removeLocalMessage,
} from "./timeline-local-message-state";

function localTextEvent(
  transactionId: string,
  status: TimelineEventData["status"],
  localSendState: TimelineEventData["local_send_state"] = status === "Sending"
    ? "Sending"
    : { Error: { message: "failed" } },
): TimelineEventData {
  return {
    timeline_item_id: `$local:${transactionId}`,
    event_or_transaction_id: `$local:${transactionId}`,
    remote_event_id: null,
    transaction_id: transactionId,
    local_send_state: localSendState,
    status,
    content: { type: "Text", body: "hello", formatted_body: null, format: null },
  } as TimelineEventData;
}

function eventItem(event: TimelineEventData): TimelineItemData {
  return { type: "Event", event } as TimelineItemData;
}

describe("timeline local message state", () => {
  it("classifies retryable local send errors", () => {
    expect(isOutstandingLocalMessage(localTextEvent("tx1", { Error: { message: "failed" } }))).toBe(true);
    expect(isOutstandingLocalMessage(localTextEvent("tx2", "Sending"))).toBe(false);
    expect(isOutstandingLocalMessage({
      ...localTextEvent("tx3", { Error: { message: "failed" } }),
      transaction_id: null,
    })).toBe(false);
  });

  it("marks a matching local message as sending for retry", () => {
    const failed = eventItem(localTextEvent("tx1", { Error: { message: "failed" } }));
    const other = eventItem(localTextEvent("tx2", { Error: { message: "other" } }));

    const next = markLocalMessageRetrySending([failed, other], "tx1");

    expect(next[0]?.type).toBe("Event");
    expect(next[0]?.type === "Event" ? next[0].event.status : null).toBe("Sending");
    expect(next[0]?.type === "Event" ? next[0].event.local_send_state : null).toBe("Sending");
    expect(next[1]).toBe(other);
  });

  it("marks a matching local message with retry failure details", () => {
    const sending = eventItem(localTextEvent("tx1", "Sending"));
    const other = eventItem(localTextEvent("tx2", { Error: { message: "other" } }));

    const next = markLocalMessageRetryFailed([sending, other], "tx1", "retry failed");

    expect(next[0]?.type).toBe("Event");
    expect(next[0]?.type === "Event" ? next[0].event.status : null)
      .toEqual({ Error: { message: "retry failed" } });
    expect(next[0]?.type === "Event" ? next[0].event.local_send_state : null)
      .toEqual({ Error: { message: "retry failed" } });
    expect(next[1]).toBe(other);
  });

  it("removes a local message by its local transaction item id", () => {
    const failed = eventItem({
      ...localTextEvent("tx1", { Error: { message: "failed" } }),
      transaction_id: null,
    });
    const other = eventItem(localTextEvent("tx2", { Error: { message: "other" } }));

    const next = removeLocalMessage([failed, other], "tx1");

    expect(next).toEqual([other]);
  });
});
