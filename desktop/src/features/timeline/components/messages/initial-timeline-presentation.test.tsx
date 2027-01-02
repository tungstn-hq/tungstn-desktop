// @vitest-environment happy-dom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import {
    deriveInitialTimelinePresentation,
    isFocusTargetAtTimelineTail,
} from "./initial-timeline-presentation";
import { item, textEvent } from "./message-panel-test-utils";
import { useInitialTimelinePresentation } from "./use-initial-timeline-presentation";

function PresentationProbe({
    destinationPlacementPending,
    sourcePending,
    presentationGeneration,
    viewKey,
}: {
    destinationPlacementPending: boolean;
    sourcePending: boolean;
    presentationGeneration: number;
    viewKey: string;
}) {
    const pending = useInitialTimelinePresentation({
        destinationPlacementPending,
        sourcePending,
        presentationGeneration,
        viewKey,
    });
    return <output data-pending={pending} />;
}

describe("deriveInitialTimelinePresentation", () => {
    it("waits for destination source readiness and placement", () => {
        expect(deriveInitialTimelinePresentation({
            destinationPlacementPending: false,
            hasSettled: false,
            sourcePending: true,
        })).toEqual({ pending: true, shouldSettle: false });
        expect(deriveInitialTimelinePresentation({
            destinationPlacementPending: true,
            hasSettled: false,
            sourcePending: false,
        })).toEqual({ pending: true, shouldSettle: false });
        expect(deriveInitialTimelinePresentation({
            destinationPlacementPending: false,
            hasSettled: false,
            sourcePending: false,
        })).toEqual({ pending: false, shouldSettle: true });
    });

    it("never reactivates after the presentation has settled", () => {
        expect(deriveInitialTimelinePresentation({
            destinationPlacementPending: true,
            hasSettled: true,
            sourcePending: true,
        })).toEqual({ pending: false, shouldSettle: false });
    });
});

describe("useInitialTimelinePresentation", () => {
    it("latches readiness per presentation generation and SDK view key", () => {
        const container = document.createElement("div");
        document.body.appendChild(container);
        const root = createRoot(container);
        const pending = () => container.querySelector("output")?.getAttribute("data-pending");

        act(() => root.render(
            <PresentationProbe
                destinationPlacementPending={false}
                sourcePending
                presentationGeneration={1}
                viewKey="live"
            />,
        ));
        expect(pending()).toBe("true");

        act(() => root.render(
            <PresentationProbe
                destinationPlacementPending={false}
                sourcePending={false}
                presentationGeneration={1}
                viewKey="live"
            />,
        ));
        expect(pending()).toBe("false");

        act(() => root.render(
            <PresentationProbe
                destinationPlacementPending
                sourcePending
                presentationGeneration={1}
                viewKey="live"
            />,
        ));
        expect(pending()).toBe("false");

        act(() => root.render(
            <PresentationProbe
                destinationPlacementPending={false}
                sourcePending
                presentationGeneration={2}
                viewKey="live"
            />,
        ));
        expect(pending()).toBe("true");

        act(() => root.unmount());
        container.remove();
    });
});

describe("isFocusTargetAtTimelineTail", () => {
    it("matches the live tail or an omitted threaded reply whose root sits at the tail", () => {
        const older = textEvent({ id: "$older" });
        const root = textEvent({ id: "$root" });
        const reply = { ...textEvent({ id: "$reply" }), thread_root_event_id: "$root" };

        expect(isFocusTargetAtTimelineTail({
            items: [item(older), item(root)],
            events: [older, root],
            targetEventId: "$root",
            showStateEvents: false,
        })).toBe(true);

        expect(isFocusTargetAtTimelineTail({
            items: [item(older), item(root)],
            events: [older, root, reply],
            targetEventId: "$reply",
            showStateEvents: false,
        })).toBe(true);

        expect(isFocusTargetAtTimelineTail({
            items: [item(older), item(root)],
            events: [older, root],
            targetEventId: "$older",
            showStateEvents: false,
        })).toBe(false);

        expect(isFocusTargetAtTimelineTail({
            items: [],
            events: [],
            targetEventId: "$root",
            showStateEvents: false,
        })).toBe(false);
    });
});
