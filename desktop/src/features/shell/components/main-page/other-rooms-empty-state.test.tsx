// @vitest-environment happy-dom

import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OtherRoomsEmptyState } from "./other-rooms-empty-state";

describe("OtherRoomsEmptyState", () => {
    let container: HTMLDivElement;
    let root: Root;

    beforeEach(() => {
        container = document.createElement("div");
        document.body.appendChild(container);
        root = createRoot(container);
    });

    afterEach(async () => {
        await act(async () => {
            root.unmount();
        });
        container.remove();
    });

    it("opens the join or create dialog from the empty state action", async () => {
        const onJoinClick = vi.fn();

        await act(async () => {
            root.render(createElement(OtherRoomsEmptyState, { onJoinClick }));
        });

        const button = Array.from(container.querySelectorAll("button"))
            .find((entry) => entry.textContent?.includes("Join or Create"));

        expect(button).toBeTruthy();

        await act(async () => {
            button?.click();
        });

        expect(onJoinClick).toHaveBeenCalledOnce();
    });
});
