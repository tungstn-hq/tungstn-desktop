import { describe, expect, it } from "vitest";
import { timelineEventMatches, timelineEventScrollTokens } from "./event-tile";
import { textEvent } from "./message-panel-test-utils";

describe("timeline event scroll tokens", () => {
    it("matches remote, transaction, and bridge-scoped item identifiers", () => {
        const event = textEvent({
            id: "timeline-item",
            remoteEventId: "$remote",
            transactionId: "txn-1",
        });

        expect(timelineEventScrollTokens(event)).toEqual(["$remote", "timeline-item", "txn-1"]);
        expect(timelineEventMatches(event, "$remote")).toBe(true);
        expect(timelineEventMatches(event, "timeline-item")).toBe(true);
        expect(timelineEventMatches(event, "txn-1")).toBe(true);
        expect(timelineEventMatches(event, "$other")).toBe(false);
    });
});
