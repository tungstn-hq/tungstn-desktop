import { RestartUpdateButton } from "./restart-update-button";
/**
 * Main page — 3-pane desktop layout (sidebar + room list + chat view).
 */

import { EventNavigationHost, NavigationHistoryControls, openConversation, RoomJoinHost, useNavigationRestoration } from "@/features/navigation";
import { useCallback, useEffect, useState, type ComponentType, type ReactNode } from "react";
import { useCoreEvents } from "@/hooks/use-core-events";
import { useNotificationAudioService } from "@/core/events/notification-audio-service";
import {
    useAppBadgeCountSync,
    useNotificationClickActions,
    useNotificationMainContextSync,
    useNotificationMainPolicySync,
} from "@/core/events/notification-main-sync";
import { useNotificationStore } from "@/stores/notification-store";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";
import { useClientStore } from "@/stores/client-store";
import { commandIds } from "@/core/commands/ids";
import { useCommandHandler } from "@/core/commands/use-command";
import { AddRoomDialog } from "@/features/room-list";
import { ContextActionHost } from "@/features/context-actions";
import { openSecuritySetup, SecuritySetupHost, VerificationBanner, VerificationHost } from "@/features/verification";
import { useVoiceStore, WatchedStreamPip } from "@/features/voice";
import { NewChatDialog } from "@/features/direct-messages";
import { UserInfoPopoverProvider } from "@/features/user-info-popover";
import type { RoomSummary, SpaceSummary } from "@/core/types";
import { RoomType } from "@/core/types";
import { TitleBar } from "@/components/ui/title-bar";
import { cn } from "@/lib/utils";
import { ActiveContentCoordinator } from "./main-page/active-content-coordinator";
import { GlobalNavigation } from "./main-page/global-navigation";
import { NavigationSurface } from "./main-page/navigation-surface";
import { OfflineBanner, useOnlineStatus } from "./main-page/offline-banner";
import { ShortcutOverview } from "./shortcut-overview";
import { CommandPalette } from "./command-palette";
import { hasSettingsOverlay, useShellStore } from "../state/shell-store";

let cachedSettingsOverlays: ComponentType | null = null;
let settingsOverlaysPromise: Promise<ComponentType> | null = null;

function loadSettingsOverlays(): Promise<ComponentType> {
    if (cachedSettingsOverlays) {
        return Promise.resolve(cachedSettingsOverlays);
    }
    settingsOverlaysPromise ??= import("./main-page/settings-overlays").then(
        ({ SettingsOverlays }) => {
            cachedSettingsOverlays = SettingsOverlays;
            return SettingsOverlays;
        },
        (error) => {
            settingsOverlaysPromise = null;
            throw error;
        },
    );
    return settingsOverlaysPromise;
}

export function MainPage({ sessionRestoreNotice }: { sessionRestoreNotice?: ReactNode }) {
    const isOnline = useOnlineStatus();
    const activeClientId = useClientStore((s) => s.activeClientId);
    const fetchRooms = useRoomStore((s) => s.fetchRooms);
    const activeRoomId = useRoomStore((s) => s.activeRoomId);
    const activeSpaceId = useSpaceStore((s) => s.activeSpaceId);
    const activeMetaSpace = useSpaceStore((s) => s.activeMetaSpace);
    const fetchSpaces = useSpaceStore((s) => s.fetchSpaces);
    const hydrateNotifications = useNotificationStore((s) => s.hydrate);
    const activeVoiceSessionRoomId = useVoiceStore((state) =>
        state.joinState.status === "success" ? state.joinState.data.roomId : null
    );
    const [SettingsOverlaysComponent, setSettingsOverlaysComponent] = useState<ComponentType | null>(
        () => cachedSettingsOverlays,
    );
    const settingsOverlaysMounted = useShellStore(hasSettingsOverlay);
    const settingsOverlayClosing = useShellStore((s) => s.settingsOverlayClosing);
    const settingsOverlayActive = settingsOverlaysMounted && SettingsOverlaysComponent !== null;
    const hideWorkspaceBehindSettings = settingsOverlayActive && !settingsOverlayClosing;
    const openSettingsSection = useShellStore((s) => s.openSettings);
    const openRoomSettings = useShellStore((s) => s.openRoomSettings);
    const openSpaceSettingsRoute = useShellStore((s) => s.openSpaceSettings);
    const openSettings = useCommandHandler(commandIds.settingsOpen);
    const [joinOpen, setJoinOpen] = useState(false);
    const [joinDialogSpaceId, setJoinDialogSpaceId] = useState<string | null>(null);
    const [joinDialogInitialView, setJoinDialogInitialView] = useState<"create" | "join" | "existing">("create");
    const [joinDialogInitialAddress, setJoinDialogInitialAddress] = useState("");
    const [newChatOpen, setNewChatOpen] = useState(false);
    const activeRoom = useRoomStore((state) => activeRoomId
        ? (state.rooms.find((entry) => entry.client_id === activeClientId && entry.room_id === activeRoomId) ?? null)
        : null
    );
    const activeSpace = useSpaceStore((state) => activeSpaceId
        ? (state.spaces.find((entry) => entry.client_id === activeClientId && entry.space_id === activeSpaceId) ?? null)
        : null
    );
    const shouldShowVoiceRoom =
        activeRoomId !== null
        && (
            activeRoom?.room_type === RoomType.VoipRoom
            || activeVoiceSessionRoomId === activeRoomId
        );

    const openRoomSettingsForRoom = useCallback((room: RoomSummary) => {
        openRoomSettings(room.client_id, room.room_id);
    }, [openRoomSettings]);

    const openJoinOrCreateDialog = useCallback(() => {
        setJoinDialogSpaceId(null);
        setJoinDialogInitialView("create");
        setJoinDialogInitialAddress("");
        setJoinOpen(true);
    }, []);

    const openJoinByAddressDialog = useCallback((initialAddress: string) => {
        setJoinDialogSpaceId(null);
        setJoinDialogInitialView("join");
        setJoinDialogInitialAddress(initialAddress);
        setJoinOpen(true);
    }, []);

    const openAddToSpaceDialog = useCallback((space?: SpaceSummary) => {
        const targetSpaceId = space?.space_id ?? activeSpaceId;
        if (!targetSpaceId) {
            openJoinOrCreateDialog();
            return;
        }

        setJoinDialogSpaceId(targetSpaceId);
        setJoinDialogInitialView("create");
        setJoinDialogInitialAddress("");
        setJoinOpen(true);
    }, [activeSpaceId, openJoinOrCreateDialog]);

    const openSpaceSettings = useCallback((space?: SpaceSummary) => {
        const targetSpace = space ?? activeSpace;
        if (!targetSpace) return;
        openSpaceSettingsRoute(targetSpace.client_id, targetSpace.space_id);
    }, [activeSpace, openSpaceSettingsRoute]);
    const openActiveSpaceSettings = useCallback(() => {
        openSpaceSettings();
    }, [openSpaceSettings]);

    const openDeviceSetup = useCallback(() => {
        if (activeClientId) openSecuritySetup(activeClientId);
    }, [activeClientId]);

    const openVoiceSettings = useCallback(() => {
        openSettingsSection("voice");
    }, [openSettingsSection]);

    const openRoomSettingsById = useCallback((roomId: string) => {
        const room = useRoomStore.getState().rooms.find(
            (entry) => entry.client_id === activeClientId && entry.room_id === roomId,
        ) ?? null;
        if (!room) return;
        openRoomSettingsForRoom(room);
    }, [activeClientId, openRoomSettingsForRoom]);
    const openNewChatDialog = useCallback(() => setNewChatOpen(true), []);
    const closeJoinDialog = useCallback(() => setJoinOpen(false), []);
    const closeNewChatDialog = useCallback(() => setNewChatOpen(false), []);
    const returnToVoiceRoom = useCallback((clientId: string, roomId: string) => {
        openConversation(clientId, roomId, undefined, "room");
    }, []);

    const launchNotificationReady = useNotificationClickActions();
    useNavigationRestoration(launchNotificationReady);
    useCoreEvents();
    useNotificationAudioService();
    useAppBadgeCountSync();
    useNotificationMainPolicySync();
    useNotificationMainContextSync();

    useEffect(() => {
        if (!activeClientId) return;
        fetchRooms(activeClientId);
        fetchSpaces(activeClientId);
        hydrateNotifications(activeClientId);
    }, [activeClientId, fetchRooms, fetchSpaces, hydrateNotifications]);

    useEffect(() => {
        if (!settingsOverlaysMounted || settingsOverlayClosing || SettingsOverlaysComponent) return;
        let cancelled = false;
        void loadSettingsOverlays().then(
            (LoadedSettingsOverlays) => {
                if (!cancelled) {
                    setSettingsOverlaysComponent(() => LoadedSettingsOverlays);
                }
            },
            () => {
                if (!cancelled) {
                    useShellStore.getState().closeSettings();
                }
            },
        );
        return () => {
            cancelled = true;
        };
    }, [settingsOverlaysMounted, settingsOverlayClosing, SettingsOverlaysComponent]);

    return (
        <>
            <div className="relative flex h-screen flex-col bg-shell-material">
                <TitleBar leading={<NavigationHistoryControls />} actions={<><RestartUpdateButton />{!settingsOverlayActive && <GlobalNavigation />}</>} />
                <SecuritySetupHost />
                <VerificationHost />

                <UserInfoPopoverProvider>
                    <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
                        <div
                            aria-hidden={hideWorkspaceBehindSettings || undefined}
                            inert={hideWorkspaceBehindSettings || undefined}
                            className={cn(
                                "flex min-h-0 flex-1 overflow-hidden transition-opacity duration-200 motion-reduce:transition-none",
                                hideWorkspaceBehindSettings && "pointer-events-none opacity-0",
                            )}
                        >
                            <NavigationSurface
                                onJoinClick={openJoinOrCreateDialog}
                                onNewChatClick={openNewChatDialog}
                                onSettingsClick={openSettings}
                                onVoiceSettingsClick={openVoiceSettings}
                                banners={(
                                    <>
                                        {sessionRestoreNotice}
                                        {!isOnline && <OfflineBanner />}
                                        <VerificationBanner onVerifyClick={openDeviceSetup} />
                                    </>
                                )}
                            >
                                <main className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background">
                                    <div className="pointer-events-none absolute inset-x-2 top-2 z-30 mx-auto flex max-w-xl flex-col gap-2">
                                        <EventNavigationHost inline />
                                        <RoomJoinHost onOpenJoinByAddress={openJoinByAddressDialog} />
                                    </div>
                                    <ActiveContentCoordinator
                                        key={activeClientId}
                                        activeRoom={activeRoom}
                                        activeRoomId={activeRoomId}
                                        activeSpaceId={activeSpaceId}
                                        activeMetaSpace={activeMetaSpace}
                                        shouldShowVoiceRoom={shouldShowVoiceRoom}
                                        onOpenRoomSettings={openRoomSettingsById}
                                        onOpenVoiceSettings={openVoiceSettings}
                                        onAddToSpaceClick={openAddToSpaceDialog}
                                        onOpenSpaceSettings={openActiveSpaceSettings}
                                        onJoinClick={openJoinOrCreateDialog}
                                        renderOverlay={(presentedVoiceRoomId) => (
                                            <WatchedStreamPip
                                                activeRoomId={activeRoomId}
                                                presentedVoiceRoomId={presentedVoiceRoomId}
                                                hideWorkspaceBehindSettings={hideWorkspaceBehindSettings}
                                                onReturnToRoom={returnToVoiceRoom}
                                            />
                                        )}
                                    />
                                </main>
                            </NavigationSurface>
                        </div>

                        {settingsOverlayActive && <SettingsOverlaysComponent />}
                    </div>
                </UserInfoPopoverProvider>
            </div>

            <CommandPalette />
            <ShortcutOverview />
            <AddRoomDialog
                open={joinOpen}
                onClose={closeJoinDialog}
                spaceId={joinDialogSpaceId}
                initialView={joinDialogInitialView}
                initialAddress={joinDialogInitialAddress}
            />
            <NewChatDialog
                open={newChatOpen}
                onClose={closeNewChatDialog}
            />
            <ContextActionHost
                onAddToSpace={openAddToSpaceDialog}
                onOpenJoinByAddress={openJoinByAddressDialog}
                onOpenRoomSettings={openRoomSettingsForRoom}
                onOpenSpaceSettings={openSpaceSettings}
            />
        </>
    );
}
