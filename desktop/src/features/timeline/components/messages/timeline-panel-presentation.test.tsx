// @vitest-environment happy-dom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
    ReactionPickerOverlay,
    TimelineLoadingOverlay,
    useDelayedTrue,
} from "./timeline-panel-presentation";

vi.mock("../composer/chat-emoji-picker", () => ({
    ChatEmojiPicker: () => <div data-chat-emoji-picker />,
}));

function DelayedFlag({ delayMs, value }: { delayMs: number; value: boolean }) {
    return <output data-visible={useDelayedTrue(value, delayMs)} />;
}

describe("timeline loading presentation", () => {
    let cleanup: (() => void) | null = null;

    afterEach(() => {
        cleanup?.();
        vi.useRealTimers();
    });

    it("uses one accessible, reduced-motion-aware loading indicator", () => {
        const container = document.createElement("div");
        document.body.appendChild(container);
        const root = createRoot(container);
        cleanup = () => {
            act(() => root.unmount());
            container.remove();
        };

        act(() => root.render(<TimelineLoadingOverlay visible={false} />));

        const overlay = container.querySelector("[data-timeline-loading-overlay]");
        const status = container.querySelector('[role="status"]');
        expect(overlay?.getAttribute("aria-hidden")).toBe("true");
        expect(overlay?.className).toContain("opacity-0");
        expect(status?.textContent).toContain("Loading messages");
        expect(status?.querySelector("svg")?.getAttribute("class")).toContain(
            "motion-reduce:animate-none",
        );

        act(() => root.render(<TimelineLoadingOverlay visible />));

        expect(overlay?.getAttribute("aria-hidden")).toBe("false");
        expect(overlay?.className).toContain("opacity-100");
    });

    it("reveals the subtle Loading messages label beneath the spinner after 400ms", () => {
        vi.useFakeTimers();
        const container = document.createElement("div");
        document.body.appendChild(container);
        const root = createRoot(container);
        cleanup = () => {
            act(() => root.unmount());
            container.remove();
        };

        act(() => root.render(<TimelineLoadingOverlay visible />));

        const label = () => container.querySelector<HTMLElement>("[data-timeline-loading-label-visible]");
        expect(label()?.dataset.timelineLoadingLabelVisible).toBe("false");
        expect(label()?.className).toContain("sr-only");

        act(() => vi.advanceTimersByTime(399));
        expect(label()?.dataset.timelineLoadingLabelVisible).toBe("false");

        act(() => vi.advanceTimersByTime(1));
        expect(label()?.dataset.timelineLoadingLabelVisible).toBe("true");
        expect(label()?.className).not.toContain("sr-only");
        expect(label()?.textContent).toContain("Loading messages");
    });

    it("filters a transient true state but reveals a sustained one", () => {
        vi.useFakeTimers();
        const container = document.createElement("div");
        document.body.appendChild(container);
        const root = createRoot(container);
        cleanup = () => {
            act(() => root.unmount());
            container.remove();
        };
        const visible = () => container.querySelector("output")?.getAttribute("data-visible");

        act(() => root.render(<DelayedFlag delayMs={80} value />));
        act(() => vi.advanceTimersByTime(40));
        act(() => root.render(<DelayedFlag delayMs={80} value={false} />));
        act(() => vi.advanceTimersByTime(80));
        expect(visible()).toBe("false");

        act(() => root.render(<DelayedFlag delayMs={80} value />));
        act(() => vi.advanceTimersByTime(80));
        expect(visible()).toBe("true");

        const renderLog: boolean[] = [];
        function RenderProbe({ value }: { value: boolean }) {
            const flag = useDelayedTrue(value, 80);
            renderLog.push(flag);
            return <output data-visible={flag} />;
        }
        act(() => root.render(<RenderProbe value />));
        act(() => vi.advanceTimersByTime(80));
        expect(renderLog.at(-1)).toBe(true);
        renderLog.length = 0;
        act(() => root.render(<RenderProbe value={false} />));
        expect(renderLog[0]).toBe(false);
        expect(visible()).toBe("false");
    });
});

describe("reaction picker presentation", () => {
    let cleanup: (() => void) | null = null;

    afterEach(() => {
        cleanup?.();
    });

    it("portals the picker outside the timeline containing block", () => {
        const container = document.createElement("div");
        container.style.contain = "content";
        document.body.appendChild(container);
        const root = createRoot(container);
        cleanup = () => {
            act(() => root.unmount());
            container.remove();
        };

        act(() => root.render(
            <ReactionPickerOverlay
                emojiEntries={[]}
                onSelect={vi.fn()}
                pickerState={{
                    eventId: "$event",
                    anchorRect: new DOMRect(1_400, 600, 28, 28),
                }}
            />,
        ));

        const picker = document.querySelector("[data-emoji-picker-root]");
        expect(picker).toBeTruthy();
        expect(container.querySelector("[data-emoji-picker-root]")).toBeNull();
        expect(picker?.parentElement).toBe(document.body);
    });
});
