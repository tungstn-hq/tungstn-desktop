// @vitest-environment happy-dom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NavigationSurface } from "./navigation-surface";

const renders = vi.hoisted(() => ({
    roomList: 0,
    spaceSidebar: 0,
}));

vi.mock("@/components/ui/sidebar", () => ({
    SidebarProvider: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock("@/features/room-list", () => ({
    RoomList: ({ footer }: { footer?: React.ReactNode }) => {
        renders.roomList += 1;
        return <div data-room-list>{footer}</div>;
    },
    RoomListFooter: () => <div data-room-list-footer />,
    Sidebar: () => {
        renders.spaceSidebar += 1;
        return <div data-space-sidebar />;
    },
}));

const stableActions = {
    onJoinClick: () => undefined,
    onNewChatClick: () => undefined,
    onSettingsClick: () => undefined,
    onVoiceSettingsClick: () => undefined,
};

function ShellProbe({ timelineVersion }: { timelineVersion: number }) {
    return (
        <NavigationSurface
            {...stableActions}
            banners={<div data-banner-probe="true">Banner {timelineVersion}</div>}
        >
            <main data-timeline-version={timelineVersion} />
        </NavigationSurface>
    );
}

describe("NavigationSurface", () => {
    afterEach(() => {
        renders.roomList = 0;
        renders.spaceSidebar = 0;
    });

    it("does not rerender navigation when only active-content presentation changes", () => {
        const container = document.createElement("div");
        document.body.appendChild(container);
        const root = createRoot(container);

        act(() => root.render(<ShellProbe timelineVersion={1} />));
        expect(renders).toEqual({ roomList: 1, spaceSidebar: 1 });

        act(() => root.render(<ShellProbe timelineVersion={2} />));
        expect(renders).toEqual({ roomList: 1, spaceSidebar: 1 });

        act(() => root.unmount());
        container.remove();
    });

    it("wraps banners, room list, and main content inside the inset workspace frame outside the space rail", () => {
        const container = document.createElement("div");
        document.body.appendChild(container);
        const root = createRoot(container);

        act(() => root.render(<ShellProbe timelineVersion={1} />));

        const frame = container.querySelector<HTMLElement>("[data-slot='shell-workspace-frame']");
        const spaceSidebar = container.querySelector<HTMLElement>("[data-space-sidebar]");
        const roomList = container.querySelector<HTMLElement>("[data-room-list]");
        const roomListFooter = container.querySelector<HTMLElement>("[data-room-list-footer]");
        const banner = container.querySelector<HTMLElement>("[data-banner-probe='true']");
        const main = container.querySelector<HTMLElement>("[data-timeline-version='1']");

        expect(frame).not.toBeNull();
        expect(spaceSidebar).not.toBeNull();
        expect(frame?.contains(spaceSidebar)).toBe(false);
        expect(frame?.contains(roomList)).toBe(true);
        expect(roomList?.contains(roomListFooter)).toBe(true);
        expect(frame?.contains(banner)).toBe(true);
        expect(frame?.contains(main)).toBe(true);

        act(() => root.unmount());
        container.remove();
    });
});
