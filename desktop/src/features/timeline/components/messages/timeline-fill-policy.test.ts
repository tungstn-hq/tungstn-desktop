import { describe, expect, it } from "vitest";
import type { TimelineItemData } from "@/core/types";
import { dateDivider, item, textEvent } from "./message-panel-test-utils";
import {
    canTriggerFill,
    captureVisibleTimelineSnapshot,
    createInitialFillGate,
    hasVisibleTimelineProgress,
    isBackwardFillPaused,
    MAX_INITIAL_FILL_PAGES,
    observeFillGateScroll,
    paginationReasonForTrigger,
    resolveFillGateAfterPagination,
} from "./timeline-fill-policy";

function stateEvent(id: string): TimelineItemData {
    return item({
        ...textEvent({ id }),
        content: {
            type: "State",
            state_type: "m.room.name",
            description: "changed the room name",
        },
    });
}

describe("timeline-fill-policy", () => {
    it("measures visible progress using shouldIncludeEvent and ignores orphan date dividers, state events, and ignored users", () => {
        const msg1 = textEvent({ id: "$msg-1", senderId: "@alice:example.org" });
        const ignoredMsg = textEvent({ id: "$ignored", senderId: "@muted:example.org" });
        const ignoredUsers = new Set(["@muted:example.org"]);

        const before: TimelineItemData[] = [item(msg1)];
        const afterOnlyHidden: TimelineItemData[] = [
            dateDivider("div-1", 1_700_000_000_000),
            stateEvent("$state-1"),
            item(ignoredMsg),
            item(msg1),
        ];

        const beforeSnap = captureVisibleTimelineSnapshot(before, false, ignoredUsers);
        const afterHiddenSnap = captureVisibleTimelineSnapshot(afterOnlyHidden, false, ignoredUsers);
        expect(beforeSnap).toEqual({ count: 1, firstId: "$msg-1", lastId: "$msg-1" });
        expect(afterHiddenSnap).toEqual({ count: 1, firstId: "$msg-1", lastId: "$msg-1" });
        expect(hasVisibleTimelineProgress(beforeSnap, afterHiddenSnap, true)).toBe(false);

        // When showStateEvents is enabled, non-hidden state events count as visible progress.
        const afterStateVisible = captureVisibleTimelineSnapshot(afterOnlyHidden, true, ignoredUsers);
        expect(afterStateVisible).toEqual({ count: 2, firstId: "$state-1", lastId: "$msg-1" });
        expect(hasVisibleTimelineProgress(beforeSnap, afterStateVisible, true)).toBe(true);
    });

    it("maps triggers to ViewportFill vs Wheel pagination reasons", () => {
        expect(paginationReasonForTrigger("initial")).toBe("ViewportFill");
        expect(paginationReasonForTrigger("update")).toBe("ViewportFill");
        expect(paginationReasonForTrigger("scroll")).toBe("Wheel");
        expect(paginationReasonForTrigger("manual")).toBe("Wheel");
    });

    it("caps initial automatic fills at MAX_INITIAL_FILL_PAGES and requires scrolling off bottom to unlock", () => {
        let gate = createInitialFillGate();

        for (let page = 1; page < MAX_INITIAL_FILL_PAGES; page += 1) {
            expect(canTriggerFill(gate, "initial")).toBe(true);
            const next = resolveFillGateAfterPagination({
                gate,
                trigger: "initial",
                hitBoundary: false,
                paginatorContinued: true,
                visibleProgress: true,
            });
            expect(next.continueFilling).toBe(true);
            expect(next.gate).toEqual({ kind: "active", initialPages: page });
            gate = next.gate;
        }

        const capped = resolveFillGateAfterPagination({
            gate,
            trigger: "initial",
            hitBoundary: false,
            paginatorContinued: true,
            visibleProgress: true,
        });
        expect(capped.continueFilling).toBe(false);
        expect(capped.gate).toEqual({ kind: "initial-settled-awaiting-scroll" });
        gate = capped.gate;

        expect(canTriggerFill(gate, "initial")).toBe(false);
        expect(canTriggerFill(gate, "update")).toBe(false);
        expect(canTriggerFill(gate, "scroll")).toBe(false);
        expect(canTriggerFill(gate, "manual")).toBe(true);

        // Programmatic scroll pinned at bottom must not unlock.
        gate = observeFillGateScroll(
            gate,
            { isAtBottom: true, inBackwardTriggerZone: true, inForwardTriggerZone: true },
            true,
        );
        expect(gate).toEqual({ kind: "initial-settled-awaiting-scroll" });

        // User scrolling off bottom unlocks automatic scroll pagination.
        gate = observeFillGateScroll(
            gate,
            { isAtBottom: false, inBackwardTriggerZone: true, inForwardTriggerZone: false },
            true,
        );
        expect(gate).toEqual({ kind: "active", initialPages: 0 });
        expect(canTriggerFill(gate, "scroll")).toBe(true);
    });

    it("blocks update and in-zone scroll after stalling with zero visible progress until leaving trigger zone or clicking manual", () => {
        const stalled = resolveFillGateAfterPagination({
            gate: createInitialFillGate(),
            trigger: "initial",
            hitBoundary: false,
            paginatorContinued: true,
            visibleProgress: false,
        });
        expect(stalled.continueFilling).toBe(false);
        expect(stalled.gate).toEqual({
            kind: "stalled-no-visible-progress",
            leftTriggerZone: false,
        });

        // Unmounting spinner ("update") and bottom-pin scroll inside trigger zone are blocked.
        expect(canTriggerFill(stalled.gate, "initial")).toBe(false);
        expect(canTriggerFill(stalled.gate, "update")).toBe(false);
        expect(canTriggerFill(stalled.gate, "scroll")).toBe(false);
        expect(canTriggerFill(stalled.gate, "manual")).toBe(true);

        const stillInZone = observeFillGateScroll(
            stalled.gate,
            { isAtBottom: true, inBackwardTriggerZone: true, inForwardTriggerZone: true },
            true,
        );
        expect(stillInZone).toEqual({
            kind: "stalled-no-visible-progress",
            leftTriggerZone: false,
        });
        expect(canTriggerFill(stillInZone, "scroll")).toBe(false);

        // Leaving the backward trigger zone re-arms scroll-triggered fills.
        const leftZone = observeFillGateScroll(
            stillInZone,
            { isAtBottom: true, inBackwardTriggerZone: false, inForwardTriggerZone: true },
            true,
        );
        expect(leftZone).toEqual({
            kind: "stalled-no-visible-progress",
            leftTriggerZone: true,
        });
        expect(canTriggerFill(leftZone, "scroll")).toBe(true);
        expect(canTriggerFill(leftZone, "update")).toBe(false);
    });

    it("bounds manual fills to a single page and keeps the notice paused on non-scrollable or stalled lists", () => {
        const manualResult = resolveFillGateAfterPagination({
            gate: { kind: "stalled-no-visible-progress", leftTriggerZone: false },
            trigger: "manual",
            hitBoundary: false,
            paginatorContinued: true,
            visibleProgress: true,
        });
        expect(manualResult.continueFilling).toBe(false);
        expect(canTriggerFill(manualResult.gate, "update")).toBe(false);
        expect(canTriggerFill(manualResult.gate, "manual")).toBe(true);

        // Paused notice state for non-scrollable list vs scrolled-down list vs hitStart.
        expect(
            isBackwardFillPaused(
                { kind: "initial-settled-awaiting-scroll" },
                false,
                { clientHeight: 600, scrollHeight: 400, scrollTop: 0 },
            ),
        ).toBe(true);
        expect(
            isBackwardFillPaused(
                { kind: "initial-settled-awaiting-scroll" },
                false,
                { clientHeight: 600, scrollHeight: 1_500, scrollTop: 900 },
            ),
        ).toBe(false);
        expect(
            isBackwardFillPaused(
                { kind: "stalled-no-visible-progress", leftTriggerZone: false },
                false,
                { clientHeight: 600, scrollHeight: 1_500, scrollTop: 900 },
            ),
        ).toBe(true);
        expect(
            isBackwardFillPaused(
                { kind: "stalled-no-visible-progress", leftTriggerZone: false },
                true,
                { clientHeight: 600, scrollHeight: 400, scrollTop: 0 },
            ),
        ).toBe(false);
    });
});
