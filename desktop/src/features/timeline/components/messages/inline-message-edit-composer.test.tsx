// @vitest-environment happy-dom
import { act, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    cleanupComposerTestDom,
    setupComposerTestDom,
    textTimelineEvent,
    type ComposerTestDom,
} from "../composer/composer-test-harness";
import { InlineMessageEditComposer } from "./inline-message-edit-composer";

describe("Inline message save", () => {
    let dom: ComposerTestDom;

    beforeEach(() => { dom = setupComposerTestDom(); });
    afterEach(async () => { await cleanupComposerTestDom(dom); });

    it("prevents duplicate submissions before a rerender and allows retry after failure", async () => {
        let rejectSave!: (error: Error) => void;
        const onSave = vi.fn()
            .mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { rejectSave = reject; }))
            .mockResolvedValue(undefined);
        const onCancel = vi.fn();
        const event = textTimelineEvent();
        await act(async () => {
            dom.root.render(createElement(InlineMessageEditComposer, {
                clientId: "client", event, emojiEntries: [], members: [],
                roomEmoticonMap: new Map(), mentionLabelMap: new Map(), onCancel, onSave,
            }));
        });
        const save = dom.container.querySelector<HTMLButtonElement>('[data-testid="inline-message-edit-save"]')!;
        expect(save.disabled).toBe(true);

        await act(async () => { dom.container.querySelector<HTMLButtonElement>('[data-testid="type-message"]')!.click(); });
        expect(save.disabled).toBe(false);
        await act(async () => {
            // The editor and Save button can both submit before React flushes state.
            dom.container.querySelector<HTMLButtonElement>('[data-testid="submit"]')!.click();
            save.click();
        });
        expect(onSave).toHaveBeenCalledExactlyOnceWith(event, "hello");
        expect(save.disabled).toBe(true);
        expect(save.getAttribute("aria-busy")).toBe("true");
        expect(save.textContent).toBeTruthy();

        const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
        try {
            await act(async () => { rejectSave(new Error("controlled failure")); });
            expect(dom.container.textContent).toContain("Failed to save edit.");
            expect(save.disabled).toBe(false);
            expect(save.hasAttribute("aria-busy")).toBe(false);
            await act(async () => { save.click(); });
            expect(onSave).toHaveBeenCalledTimes(2);
            expect(onCancel).not.toHaveBeenCalled();
        } finally {
            errorLog.mockRestore();
        }
    });
});
