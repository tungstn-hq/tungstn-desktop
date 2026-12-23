import {
    memo,
    useLayoutEffect,
    type CSSProperties,
    type ReactNode,
} from "react";
import { SidebarProvider } from "@/components/ui/sidebar";
import { RoomList, RoomListFooter, Sidebar as SpaceSidebar } from "@/features/room-list";
import {
    currentRoomSwitchIdentity,
    markNavigationSurfaceRender,
    markRoomSwitchPhase,
} from "@/core/performance/room-switch-performance";
import { useRoomStore } from "@/stores/room-store";

const NAVIGATION_SIDEBAR_STYLE = {
    "--sidebar-width": "clamp(12rem, 32vw, 16rem)",
} as CSSProperties;

export interface NavigationSurfaceProps {
    onJoinClick: () => void;
    onNewChatClick: () => void;
    onSettingsClick: () => void;
    onVoiceSettingsClick: () => void;
    banners?: ReactNode;
    children?: ReactNode;
}

function NavigationSelectionCommitMarker() {
    const activeRoomId = useRoomStore((state) => state.activeRoomId);

    useLayoutEffect(() => {
        markRoomSwitchPhase(
            "navigation-committed",
            currentRoomSwitchIdentity(activeRoomId),
        );
    }, [activeRoomId]);

    return null;
}

const SpaceRailSlot = memo(function SpaceRailSlot({
    onJoinClick,
    onSettingsClick,
}: {
    onJoinClick: () => void;
    onSettingsClick: () => void;
}) {
    useLayoutEffect(() => {
        markNavigationSurfaceRender();
    });

    return (
        <SpaceSidebar
            onJoinClick={onJoinClick}
            onSettingsClick={onSettingsClick}
        />
    );
});

const RoomListSlot = memo(function RoomListSlot({
    onNewChatClick,
    onSettingsClick,
    onVoiceSettingsClick,
}: {
    onNewChatClick: () => void;
    onSettingsClick: () => void;
    onVoiceSettingsClick: () => void;
}) {
    return (
        <RoomList
            onNewChatClick={onNewChatClick}
            footer={(
                <RoomListFooter
                    onSettingsClick={onSettingsClick}
                    onVoiceSettingsClick={onVoiceSettingsClick}
                />
            )}
        />
    );
});

export const NavigationSurface = memo(function NavigationSurface({
    onJoinClick,
    onNewChatClick,
    onSettingsClick,
    onVoiceSettingsClick,
    banners,
    children,
}: NavigationSurfaceProps) {
    return (
        <SidebarProvider
            defaultOpen
            className="relative min-w-0 flex-1 overflow-hidden bg-transparent"
            style={NAVIGATION_SIDEBAR_STYLE}
        >
            <NavigationSelectionCommitMarker />
            <SpaceRailSlot
                onJoinClick={onJoinClick}
                onSettingsClick={onSettingsClick}
            />
            <div className="flex min-h-0 min-w-0 flex-1 flex-col pr-2 pb-2">
                <div
                    data-slot="shell-workspace-frame"
                    className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-sm border border-border/60 bg-background shadow-xs"
                >
                    <div
                        data-slot="shell-banners"
                        className="shrink-0 bg-background empty:hidden"
                    >
                        {banners}
                    </div>
                    <div className="flex min-h-0 flex-1 overflow-hidden">
                        <RoomListSlot
                            onNewChatClick={onNewChatClick}
                            onSettingsClick={onSettingsClick}
                            onVoiceSettingsClick={onVoiceSettingsClick}
                        />
                        {children}
                    </div>
                </div>
            </div>
        </SidebarProvider>
    );
});
