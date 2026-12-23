import type { TimelineItemData, TimelinePaginationReason } from "@/core/types";
import { shouldIncludeEvent } from "./message-panel-rows";
import type { ScrollPanelFillTrigger } from "./scroll-panel-types";

export const MAX_INITIAL_FILL_PAGES = 3;

export type FillDirectionGate =
    | { kind: "active"; initialPages: number }
    | { kind: "initial-settled-awaiting-scroll" }
    | { kind: "stalled-no-visible-progress"; leftTriggerZone: boolean };

export interface VisibleTimelineSnapshot {
    count: number;
    firstId: string | null;
    lastId: string | null;
}

export interface ViewportScrollObservation {
    isAtBottom: boolean;
    inBackwardTriggerZone: boolean;
    inForwardTriggerZone: boolean;
}

export interface FillGateTransitionResult {
    gate: FillDirectionGate;
    continueFilling: boolean;
}

export function createInitialFillGate(): FillDirectionGate {
    return { kind: "active", initialPages: 0 };
}

export function paginationReasonForTrigger(
    trigger: ScrollPanelFillTrigger,
): TimelinePaginationReason {
    switch (trigger) {
        case "initial":
        case "update":
            return "ViewportFill";
        case "scroll":
        case "manual":
            return "Wheel";
    }
}

export function captureVisibleTimelineSnapshot(
    items: TimelineItemData[],
    showStateEvents: boolean,
    ignoredUserIds?: ReadonlySet<string>,
): VisibleTimelineSnapshot {
    let count = 0;
    let firstId: string | null = null;
    let lastId: string | null = null;

    for (let index = 0; index < items.length; index += 1) {
        const item = items[index]!;
        if (item.type !== "Event") continue;
        if (!shouldIncludeEvent(items, item.event, index, showStateEvents, ignoredUserIds)) {
            continue;
        }
        const id = item.event.timeline_item_id;
        if (firstId === null) firstId = id;
        lastId = id;
        count += 1;
    }

    return { count, firstId, lastId };
}

export function hasVisibleTimelineProgress(
    before: VisibleTimelineSnapshot,
    after: VisibleTimelineSnapshot,
    backwards: boolean,
): boolean {
    if (after.count > before.count) return true;
    return backwards
        ? after.firstId !== before.firstId
        : after.lastId !== before.lastId;
}

export function canTriggerFill(
    gate: FillDirectionGate,
    trigger: ScrollPanelFillTrigger,
): boolean {
    switch (gate.kind) {
        case "active":
            return true;
        case "initial-settled-awaiting-scroll":
            return trigger === "manual";
        case "stalled-no-visible-progress":
            if (trigger === "manual") return true;
            if (trigger === "scroll") return gate.leftTriggerZone;
            return false;
    }
}

export function observeFillGateScroll(
    gate: FillDirectionGate,
    observation: ViewportScrollObservation,
    backwards: boolean,
): FillDirectionGate {
    if (gate.kind === "initial-settled-awaiting-scroll") {
        const unlocked = backwards
            ? !observation.isAtBottom
            : !observation.inForwardTriggerZone;
        return unlocked ? createInitialFillGate() : gate;
    }

    if (gate.kind === "stalled-no-visible-progress") {
        const inTriggerZone = backwards
            ? observation.inBackwardTriggerZone
            : observation.inForwardTriggerZone;
        if (!inTriggerZone && !gate.leftTriggerZone) {
            return { kind: "stalled-no-visible-progress", leftTriggerZone: true };
        }
        return gate;
    }

    return gate;
}

export function resolveFillGateAfterPagination({
    gate,
    trigger,
    hitBoundary,
    paginatorContinued,
    visibleProgress,
}: {
    gate: FillDirectionGate;
    trigger: ScrollPanelFillTrigger;
    hitBoundary: boolean;
    paginatorContinued: boolean;
    visibleProgress: boolean;
}): FillGateTransitionResult {
    if (hitBoundary) {
        return {
            gate: createInitialFillGate(),
            continueFilling: false,
        };
    }

    if (!paginatorContinued || !visibleProgress) {
        return {
            gate: { kind: "stalled-no-visible-progress", leftTriggerZone: false },
            continueFilling: false,
        };
    }

    if (trigger === "manual") {
        // Keep post-commit "update" fills blocked so each manual click loads a
        // single bounded page; scrolling unlocks automatic scroll fills and a
        // short/at-top list keeps the manual affordance visible.
        return {
            gate: { kind: "initial-settled-awaiting-scroll" },
            continueFilling: false,
        };
    }

    if (trigger === "initial") {
        const nextInitialPages = (gate.kind === "active" ? gate.initialPages : 0) + 1;
        if (nextInitialPages >= MAX_INITIAL_FILL_PAGES) {
            return {
                gate: { kind: "initial-settled-awaiting-scroll" },
                continueFilling: false,
            };
        }
        return {
            gate: { kind: "active", initialPages: nextInitialPages },
            continueFilling: true,
        };
    }

    return {
        gate: createInitialFillGate(),
        continueFilling: true,
    };
}

export function isBackwardFillPaused(
    gate: FillDirectionGate,
    hitStart: boolean,
    scrollNode: Pick<HTMLElement, "clientHeight" | "scrollHeight" | "scrollTop"> | null | undefined,
): boolean {
    if (hitStart) return false;
    if (gate.kind === "stalled-no-visible-progress") return true;
    if (gate.kind === "initial-settled-awaiting-scroll") {
        if (!scrollNode) return true;
        const isNonScrollable = scrollNode.scrollHeight <= scrollNode.clientHeight + 1;
        const isAtTop = scrollNode.scrollTop <= 1;
        return isNonScrollable || isAtTop;
    }
    return false;
}
