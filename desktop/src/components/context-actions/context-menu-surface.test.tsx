// @vitest-environment happy-dom

import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Bell, BellOff, Copy, LogOut } from "lucide-react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ContextMenuSurface } from "./context-menu-surface";
import type { ContextAction } from "./context-action-types";

describe("ContextMenuSurface", () => {
    let container: HTMLDivElement;
    let root: Root;

    beforeEach(() => {
        (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
        container = document.createElement("div");
        document.body.appendChild(container);
        root = createRoot(container);
    });

    afterEach(async () => {
        await act(async () => {
            root.unmount();
        });
        container.remove();
        document.body.querySelectorAll("[role='menu']").forEach((entry) => entry.remove());
    });

    it("renders selectable items, icons, separators, and destructive variants", async () => {
        const onCopy = vi.fn();
        const onLeave = vi.fn();
        const actions: ContextAction[] = [
            { kind: "item", id: "copy", label: "Copy address", icon: Copy, onSelect: onCopy },
            { kind: "separator", id: "danger-separator" },
            { kind: "item", id: "leave", label: "Leave", icon: LogOut, variant: "destructive", onSelect: onLeave },
        ];

        await act(async () => {
            root.render(createElement(
                ContextMenuSurface,
                { actions, children: createElement("button", { type: "button" }, "Target") },
            ));
        });

        await openContextMenu(container.querySelector("button")!);

        expect(document.body.querySelectorAll("[role='separator']")).toHaveLength(1);
        expect(menuItem("Leave")?.getAttribute("data-variant")).toBe("destructive");

        await act(async () => {
            menuItem("Copy address")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });
        expect(onCopy).toHaveBeenCalledTimes(1);

        await openContextMenu(container.querySelector("button")!);
        await act(async () => {
            menuItem("Leave")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });
        expect(onLeave).toHaveBeenCalledTimes(1);
    });

    it("does not invoke disabled actions", async () => {
        const onSelect = vi.fn();
        await act(async () => {
            root.render(createElement(
                ContextMenuSurface,
                {
                    actions: [{ kind: "item", id: "disabled", label: "Disabled", disabled: true, onSelect }],
                    children: createElement("button", { type: "button" }, "Target"),
                },
            ));
        });

        await openContextMenu(container.querySelector("button")!);

        const item = menuItem("Disabled");
        expect(item?.getAttribute("data-disabled")).toBe("");

        await act(async () => {
            item?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });
        expect(onSelect).not.toHaveBeenCalled();
    });

    it("renders portaled submenus with labels, badges, and radio groups", async () => {
        const onModeChange = vi.fn();
        const onResetDefault = vi.fn();
        const actions: ContextAction[] = [
            {
                kind: "submenu",
                id: "notifications",
                label: "Notifications",
                icon: Bell,
                badge: "Custom",
                contentClassName: "min-w-48",
                items: [
                    { kind: "label", id: "notifications.status", label: "Custom notifications (3 rooms)" },
                    {
                        kind: "radio-group",
                        id: "notifications.modes",
                        value: "Notify",
                        onValueChange: onModeChange,
                        options: [
                            { value: "Notify", label: "All messages", icon: Bell, disabled: true },
                            { value: "DontNotify", label: "Mute", icon: BellOff, disabled: false },
                        ],
                    },
                    { kind: "separator", id: "notifications.sep" },
                    { kind: "item", id: "notifications.default", label: "Use default", onSelect: onResetDefault },
                ],
            },
        ];

        await act(async () => {
            root.render(createElement(
                ContextMenuSurface,
                { actions, children: createElement("button", { type: "button" }, "Target") },
            ));
        });

        await openContextMenu(container.querySelector("button")!);

        const trigger = menuItem("Notifications");
        expect(trigger).not.toBeUndefined();
        expect(trigger?.textContent).toContain("Custom");

        await act(async () => {
            trigger?.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowRight" }));
        });

        const subContent = document.body.querySelector<HTMLElement>('[data-slot="context-menu-sub-content"]');
        expect(subContent).not.toBeNull();
        expect(container.contains(subContent)).toBe(false);
        expect(subContent?.textContent).toContain("Custom notifications (3 rooms)");

        const radioItems = Array.from(document.body.querySelectorAll<HTMLElement>("[role='menuitemradio']"));
        const allItem = radioItems.find((entry) => entry.textContent?.includes("All messages"));
        const muteItem = radioItems.find((entry) => entry.textContent?.includes("Mute"));

        expect(allItem?.getAttribute("data-state")).toBe("checked");
        expect(allItem?.getAttribute("data-disabled")).toBe("");
        expect(muteItem?.getAttribute("data-state")).toBe("unchecked");

        await act(async () => {
            allItem?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });
        expect(onModeChange).not.toHaveBeenCalled();

        await act(async () => {
            muteItem?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });
        expect(onModeChange).toHaveBeenCalledWith("DontNotify");
    });

    it("allows selecting an enabled radio option matching the current value to supersede pending updates", async () => {
        const onModeChange = vi.fn();
        const actions: ContextAction[] = [
            {
                kind: "submenu",
                id: "notifications",
                label: "Notifications",
                items: [
                    {
                        kind: "radio-group",
                        id: "notifications.modes",
                        value: "Notify",
                        onValueChange: onModeChange,
                        options: [
                            { value: "Notify", label: "All messages", disabled: false },
                            { value: "DontNotify", label: "Mute", disabled: true },
                        ],
                    },
                ],
            },
        ];

        await act(async () => {
            root.render(createElement(
                ContextMenuSurface,
                { actions, children: createElement("button", { type: "button" }, "Target") },
            ));
        });

        await openContextMenu(container.querySelector("button")!);
        await act(async () => {
            menuItem("Notifications")?.dispatchEvent(
                new KeyboardEvent("keydown", { bubbles: true, key: "ArrowRight" }),
            );
        });

        const allItem = Array.from(document.body.querySelectorAll<HTMLElement>("[role='menuitemradio']"))
            .find((entry) => entry.textContent?.includes("All messages"));
        await act(async () => {
            allItem?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });
        expect(onModeChange).toHaveBeenCalledWith("Notify");
    });
});

async function openContextMenu(target: HTMLElement): Promise<void> {
    await act(async () => {
        target.dispatchEvent(new MouseEvent("contextmenu", {
            bubbles: true,
            button: 2,
            clientX: 12,
            clientY: 12,
        }));
    });
}

function menuItem(label: string): HTMLElement | undefined {
    return Array.from(document.body.querySelectorAll<HTMLElement>("[role='menuitem']"))
        .find((entry) => entry.textContent?.includes(label));
}
