// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { reactionPickerId, useTimelineReactionPicker } from "./use-timeline-reaction-picker";

it("exposes the controlled picker, dismisses with Escape, and returns focus", async () => {
    const onToggle = vi.fn();
    function Probe() {
        const { pickerState, openPicker, selectReaction } = useTimelineReactionPicker(onToggle);
        return <>
            <button
                data-emoji-picker-button
                aria-expanded={Boolean(pickerState)}
                aria-controls={pickerState ? reactionPickerId(pickerState.eventId) : undefined}
                onClick={(event) => openPicker("$event", event.currentTarget.getBoundingClientRect())}
            >Reactions</button>
            {pickerState && <div id={reactionPickerId(pickerState.eventId)} data-emoji-picker-root>
                <button onClick={() => selectReaction("$event", "😀")}>Smile</button>
            </div>}
        </>;
    }
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(<Probe />));
    try {
        const trigger = container.querySelector("button")!;
        trigger.focus();
        await act(async () => trigger.click());
        expect(trigger.getAttribute("aria-expanded")).toBe("true");
        const picker = document.getElementById(trigger.getAttribute("aria-controls")!)!;
        picker.querySelector("button")!.focus();
        await act(async () => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
        expect(trigger.getAttribute("aria-expanded")).toBe("false");
        expect(document.activeElement).toBe(trigger);
        expect(onToggle).not.toHaveBeenCalled();
        await act(async () => trigger.click());
        await act(async () => container.querySelector<HTMLButtonElement>("[data-emoji-picker-root] button")!.click());
        expect(onToggle).toHaveBeenCalledExactlyOnceWith("$event", "😀");
        expect(document.activeElement).toBe(trigger);
    } finally {
        await act(async () => root.unmount());
        container.remove();
    }
});

it("forwards optional reaction metadata when selecting a custom reaction", async () => {
    const onToggle = vi.fn();
    function Probe() {
        const { pickerState, openPicker, selectReaction } = useTimelineReactionPicker(onToggle);
        return <>
            <button
                data-emoji-picker-button
                onClick={(event) => openPicker("$event", event.currentTarget.getBoundingClientRect())}
            >Reactions</button>
            {pickerState && <div id={reactionPickerId(pickerState.eventId)} data-emoji-picker-root>
                <button onClick={() => selectReaction("$event", "mxc://example.org/blobcat", { shortcode: ":blobcat:" })}>Blobcat</button>
            </div>}
        </>;
    }
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(<Probe />));
    try {
        const trigger = container.querySelector("button")!;
        trigger.focus();
        await act(async () => trigger.click());
        await act(async () => container.querySelector<HTMLButtonElement>("[data-emoji-picker-root] button")!.click());
        expect(onToggle).toHaveBeenCalledExactlyOnceWith("$event", "mxc://example.org/blobcat", { shortcode: ":blobcat:" });
        expect(document.activeElement).toBe(trigger);
    } finally {
        await act(async () => root.unmount());
        container.remove();
    }
});
