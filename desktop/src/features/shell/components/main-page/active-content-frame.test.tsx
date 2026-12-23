// @vitest-environment happy-dom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import { ActiveContentFrame } from "./active-content-frame";

describe("ActiveContentFrame", () => {
    it("keeps existing timeline DOM mounted during the urgent loading handoff", () => {
        const container = document.createElement("div");
        document.body.appendChild(container);
        const root = createRoot(container);
        const content = <div data-existing-timeline />;

        act(() => root.render(
            <ActiveContentFrame content={content} presentationPending={false} />,
        ));
        const existingTimeline = container.querySelector("[data-existing-timeline]");

        act(() => root.render(
            <ActiveContentFrame
                content={content}
                loadingContent={<div data-destination-chrome />}
                presentationPending
            />,
        ));

        expect(container.querySelector("[data-existing-timeline]")).toBe(existingTimeline);
        expect(existingTimeline?.parentElement?.getAttribute("aria-hidden")).toBe("true");
        expect(container.querySelector("[data-destination-chrome]")).not.toBeNull();

        act(() => root.unmount());
        container.remove();
    });
});
