// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { Button } from "@/components/ui/button";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ActiveStreamControlMenu } from "@/features/voice";
import { RoomListFooter } from "./room-list-footer";

const sidebar = vi.hoisted(() => ({ state: "expanded" as "expanded" | "collapsed" }));

vi.mock("@/components/ui/sidebar", () => ({
    SidebarFooter: ({ children, ...props }: React.ComponentProps<"div">) =>
        createElement("div", props, children),
    useSidebar: () => sidebar,
}));

vi.mock("./left-panel-footer", () => ({
    CollapsedLeftPanelFooter: () =>
        createElement("button", { type: "button", "data-left-panel-avatar-trigger": true }, "User menu"),
    LeftPanelFooter: () =>
        createElement(ActiveStreamControlMenu, {
            trigger: createElement(Button, {}, "Camera options"),
            changeSettingsLabel: "Change camera settings",
            stopLabel: "Stop camera",
            onChangeSettings: vi.fn(),
            onStop: vi.fn(),
        }),
}));

it("dismisses the expanded footer's portaled menu and restores focus to the collapsed avatar trigger", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const render = () =>
        root.render(
            createElement(
                TooltipProvider,
                null,
                createElement(RoomListFooter, {
                    onSettingsClick: vi.fn(),
                    onVoiceSettingsClick: vi.fn(),
                }),
            ),
        );

    try {
        await act(async () => {
            render();
        });
        const footer = container.querySelector<HTMLElement>('[data-slot="room-list-footer"]')!;
        expect(footer.className).toContain("border-t");
        expect(footer.className).toContain("border-border");
        expect(footer.className).toContain("bg-background");
        expect(footer.className).toContain("p-0");

        const trigger = container.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')!;
        await act(async () => {
            trigger.focus();
            trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
        });
        document.querySelector<HTMLElement>('[role="menuitem"]')!.focus();

        sidebar.state = "collapsed";
        await act(async () => {
            render();
        });

        expect(footer.className).toContain("border-t");
        expect(footer.className).toContain("border-border");
        expect(footer.className).toContain("pb-3.25");
        expect(document.querySelector('[role="menu"]')).toBeNull();
        expect(container.querySelector('[aria-haspopup="menu"]')).toBeNull();
        expect(document.activeElement).toBe(container.querySelector("[data-left-panel-avatar-trigger]"));
    } finally {
        await act(async () => {
            root.unmount();
        });
        container.remove();
        sidebar.state = "expanded";
    }
});
