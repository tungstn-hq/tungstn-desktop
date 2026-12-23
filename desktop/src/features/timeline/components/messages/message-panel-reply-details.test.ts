import { describe, expect, it } from "vitest";
import { buildMessagePanelRows } from "./message-panel-rows";
import { item, textEvent } from "./message-panel-test-utils";

describe("buildMessagePanelRows reply details", () => {
    it("prefers matrix-sdk-ui embedded details over a local timeline lookup", () => {
        const sdkTarget = textEvent({
            id: "$target",
            senderId: "@sdk:example.com",
            senderName: "SDK Target",
        });
        const fallbackTarget = textEvent({
            id: "$target",
            senderId: "@fallback:example.com",
            senderName: "Fallback Target",
        });
        const embedded = {
            sender_id: sdkTarget.sender_id,
            sender_name: sdkTarget.sender_name,
            sender_avatar_url: sdkTarget.sender_avatar_url,
            timestamp: sdkTarget.timestamp,
            content: sdkTarget.content,
            is_edited: sdkTarget.is_edited,
            is_redacted: sdkTarget.is_redacted,
        };
        const reply = textEvent({
            id: "$reply",
            replyToEventId: "$target",
            replyDetails: { state: "Ready", event: embedded },
        });

        const rows = buildMessagePanelRows({
            eventById: new Map([["$target", fallbackTarget]]),
            hitStart: false,
            items: [item(reply)],
            showStateEvents: false,
        });
        const row = rows.find((entry) => entry.kind === "event");

        expect(row?.repliedToEvent).toBe(embedded);
    });
});
