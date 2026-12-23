// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TimelineEventData } from "@/core/types";
import { textEvent } from "./message-panel-test-utils";
import type { ListItem } from "./skeleton-item";
import { useReplyDetails } from "./use-reply-details";

function HookHarness({
  fetchReplyDetails,
  listItems,
}: {
  fetchReplyDetails: (clientId: string, roomId: string, replyingEventId: string) => Promise<void>;
  listItems: ListItem[];
}) {
  useReplyDetails({
    clientId: "client-1",
    roomId: "!room:example.com",
    listItems,
    fetchReplyDetails,
  });
  return null;
}

function embeddedReplyEvent(event: TimelineEventData) {
  return {
    sender_id: event.sender_id,
    sender_name: event.sender_name,
    sender_avatar_url: event.sender_avatar_url,
    timestamp: event.timestamp,
    content: event.content,
    is_edited: event.is_edited,
    is_redacted: event.is_redacted,
  };
}

describe("useReplyDetails", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(async () => {
    if (root) {
      await act(async () => root?.unmount());
    }
    container?.remove();
    container = null;
    root = null;
  });

  it("asks matrix-sdk-ui for an unavailable reply using the replying event ID", async () => {
    const fetchReplyDetails = vi.fn().mockResolvedValue(undefined);
    const reply = textEvent({
      id: "$reply",
      replyToEventId: "$target",
      replyDetails: { state: "Unavailable" },
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <HookHarness
          fetchReplyDetails={fetchReplyDetails}
          listItems={[{ kind: "event", event: reply }, { kind: "event", event: reply }]}
        />,
      );
    });

    expect(fetchReplyDetails).toHaveBeenCalledTimes(1);
    expect(fetchReplyDetails).toHaveBeenCalledWith(
      "client-1",
      "!room:example.com",
      "$reply",
    );
    expect(fetchReplyDetails).not.toHaveBeenCalledWith(
      "client-1",
      "!room:example.com",
      "$target",
    );
  });

  it("leaves pending, ready, failed, and local replies under SDK ownership", async () => {
    const fetchReplyDetails = vi.fn().mockResolvedValue(undefined);
    const target = textEvent({ id: "$target" });
    const replies = [
      textEvent({
        id: "$pending",
        replyToEventId: "$target",
        replyDetails: { state: "Pending" },
      }),
      textEvent({
        id: "$ready",
        replyToEventId: "$target",
        replyDetails: { state: "Ready", event: embeddedReplyEvent(target) },
      }),
      textEvent({
        id: "$error",
        replyToEventId: "$target",
        replyDetails: { state: "Error", message: "not found" },
      }),
      textEvent({
        id: "$local",
        remoteEventId: null,
        transactionId: "txn-local",
        replyToEventId: "$target",
        replyDetails: { state: "Unavailable" },
      }),
      textEvent({
        id: "$sent-local",
        remoteEventId: "$sent-local:example.com",
        transactionId: "txn-sent-local",
        replyToEventId: "$target",
        replyDetails: { state: "Unavailable" },
      }),
    ];
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <HookHarness
          fetchReplyDetails={fetchReplyDetails}
          listItems={replies.map((event) => ({ kind: "event", event }))}
        />,
      );
    });

    expect(fetchReplyDetails).not.toHaveBeenCalled();
  });
});
