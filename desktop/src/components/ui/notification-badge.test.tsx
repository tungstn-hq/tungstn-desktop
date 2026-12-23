// @vitest-environment happy-dom

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { NotificationBadge, type NotificationBadgeSize } from "./notification-badge";

function renderBadge(count: number, size?: NotificationBadgeSize, className?: string): HTMLElement {
    const container = document.createElement("div");
    container.innerHTML = renderToStaticMarkup(
        createElement(NotificationBadge, { count, size, className }),
    );
    return container.firstElementChild as HTMLElement;
}

describe("NotificationBadge", () => {
    it("preserves the default inline sizing for title-bar and inline counters", () => {
        const badge = renderBadge(3);

        expect(badge.dataset.slot).toBe("notification-badge");
        expect(badge.dataset.size).toBe("default");
        expect(badge.className).toContain("h-4");
        expect(badge.className).toContain("min-w-4");
        expect(badge.className).toContain("px-1");
        expect(badge.className).toContain("text-xs");
        expect(badge.className).toContain("leading-none");
        expect(badge.textContent).toBe("3");
    });

    it("renders the refined compact size for icon-corner bubbles", () => {
        const badge = renderBadge(1, "sm", "absolute -right-0.5 -top-0.5 ring-2 ring-sidebar");

        expect(badge.dataset.size).toBe("sm");
        expect(badge.className).toContain("h-3.5");
        expect(badge.className).toContain("min-w-3.5");
        expect(badge.className).toContain("px-0.75");
        expect(badge.className).toContain("text-[0.625rem]");
        expect(badge.className).toContain("leading-none");
        expect(badge.className).not.toContain("h-4");
        expect(badge.className).not.toContain("text-xs");
        expect(badge.firstElementChild?.className).toContain("[text-box-trim:trim-both]");
        expect(badge.firstElementChild?.className).toContain("[text-box-edge:cap_alphabetic]");
    });

    it.each([
        { count: 1, expected: "1" },
        { count: 9, expected: "9" },
        { count: 12, expected: "12" },
        { count: 99, expected: "99" },
        { count: 100, expected: "99+" },
        { count: 999, expected: "99+" },
    ])("formats $count as $expected across compact and default sizes", ({ count, expected }) => {
        expect(renderBadge(count, "default").textContent).toBe(expected);
        expect(renderBadge(count, "sm").textContent).toBe(expected);
    });
});
