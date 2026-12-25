import { useDeferredValue, useMemo, type ReactNode } from "react";
import type { RoomSummary } from "@/core/types";
import { currentRoomSwitchIdentity } from "@/core/performance/room-switch-performance";
import { RoomLoadingView } from "@/features/timeline";
import type { ActiveMetaSpace } from "@/stores/space-store";
import { ActiveMainContent } from "./active-main-content";
import { ActiveContentFrame } from "./active-content-frame";
import { roomPresentationIsPending } from "./active-content-coordinator-model";

interface ActiveContentCoordinatorProps {
    activeMetaSpace: ActiveMetaSpace | null;
    activeRoom: RoomSummary | null;
    activeRoomId: string | null;
    activeSpaceId: string | null;
    onAddToSpaceClick: () => void;
    onJoinClick: () => void;
    onOpenRoomSettings: (roomId: string) => void;
    onOpenSpaceSettings: () => void;
    onOpenVoiceSettings: () => void;
    renderOverlay?: (presentedVoiceRoomId: string | null) => ReactNode;
    shouldShowVoiceRoom: boolean;
}

export function ActiveContentCoordinator({
    activeMetaSpace,
    activeRoom,
    activeRoomId,
    activeSpaceId,
    onAddToSpaceClick,
    onJoinClick,
    onOpenRoomSettings,
    onOpenSpaceSettings,
    onOpenVoiceSettings,
    renderOverlay,
    shouldShowVoiceRoom,
}: ActiveContentCoordinatorProps) {
    const requestedPresentation = useMemo(() => ({
        ...currentRoomSwitchIdentity(activeRoomId),
        shouldShowVoiceRoom,
    }), [activeRoomId, shouldShowVoiceRoom]);
    const presentedPresentation = useDeferredValue(requestedPresentation);
    const roomPresentationPending = roomPresentationIsPending(
        requestedPresentation,
        presentedPresentation,
    );

    // Leaving a room is cheap and must never leave the previous timeline under
    // space or home chrome while the deferred room identity catches up.
    const presentedRoomId = requestedPresentation.roomId === null
        ? null
        : presentedPresentation.roomId;
    const presentationGeneration = roomPresentationPending
        ? presentedPresentation.generation
        : requestedPresentation.generation;
    const presentedShouldShowVoiceRoom = roomPresentationPending
        ? presentedPresentation.shouldShowVoiceRoom
        : shouldShowVoiceRoom;
    const presentedVoiceRoomId = presentedShouldShowVoiceRoom ? presentedRoomId : null;

    return (
        <>
            <ActiveContentFrame
                presentationPending={roomPresentationPending}
                content={(
                    <ActiveMainContent
                        activeRoomId={presentedRoomId}
                        activeSpaceId={activeSpaceId}
                        activeMetaSpace={activeMetaSpace}
                        shouldShowVoiceRoom={presentedShouldShowVoiceRoom}
                        presentationGeneration={presentationGeneration}
                        onOpenRoomSettings={onOpenRoomSettings}
                        onOpenVoiceSettings={onOpenVoiceSettings}
                        onAddToSpaceClick={onAddToSpaceClick}
                        onOpenSpaceSettings={onOpenSpaceSettings}
                        onJoinClick={onJoinClick}
                    />
                )}
                loadingContent={roomPresentationPending && activeRoom ? (
                    <RoomLoadingView
                        generation={requestedPresentation.generation}
                        room={activeRoom}
                        onOpenRoomSettings={onOpenRoomSettings}
                    />
                ) : undefined}
            />
            {renderOverlay?.(presentedVoiceRoomId)}
        </>
    );
}
