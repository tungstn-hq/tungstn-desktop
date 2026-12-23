import { describe, expect, it } from "vitest";
import type { TimelineItemData } from "@/core/types";
import {
  mergePendingLocalMessagesIntoLiveItems,
  updatePendingLocalMessagesForLiveDiff,
  updatePendingLocalMessagesForItems,
} from "./timeline-pending-local-messages";
import { textEvent } from "./timeline-store-test-harness";

function remoteEcho(transactionId: string): TimelineItemData {
  const event = textEvent("$remote", "Synced", "delivered");
  event.raw_json = { unsigned: { transaction_id: transactionId } };
  return { type: "Event", event };
}

describe("timeline pending local messages", () => {
  it("clears a pending local echo when a remote echo names its transaction id", () => {
    const failed = textEvent(
      "$local:txn-1",
      { Error: { message: "Message send timed out" } },
      "delivered",
    );

    const pending = updatePendingLocalMessagesForItems(
      { "txn-1": failed },
      [remoteEcho("txn-1")],
    );

    expect(pending).toEqual({});
  });

  it("does not merge a cached local echo beside its remote replacement", () => {
    const failed = textEvent(
      "$local:txn-1",
      { Error: { message: "Message send timed out" } },
      "delivered",
    );
    const items = [remoteEcho("txn-1")];

    const merged = mergePendingLocalMessagesIntoLiveItems(items, { "txn-1": failed });

    expect(merged).toBe(items);
  });

  it("honors a live backend projection that removes a local transaction", () => {
    const failed = textEvent(
      "$local:txn-1",
      { Error: { message: "Message send timed out" } },
      "delivered",
    );
    const remote = textEvent("$remote", "Synced", "delivered");

    const pending = updatePendingLocalMessagesForLiveDiff(
      { "txn-1": failed },
      [{ type: "Event", event: failed }],
      [{ type: "Event", event: remote }],
    );

    expect(pending).toEqual({});
  });
});
