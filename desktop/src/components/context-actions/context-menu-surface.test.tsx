// @vitest-environment happy-dom

import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Copy, LogOut } from "lucide-react";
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
