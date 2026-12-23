import { memo } from "react";
import { Inbox } from "@/features/inbox";
import { SpacePage } from "@/features/spaces";
import { ChatView } from "@/features/timeline";
import { VoiceRoomView } from "@/features/voice";
import type { ActiveMetaSpace } from "@/stores/space-store";
import { OtherRoomsEmptyState } from "./other-rooms-empty-state";

interface ActiveMainContentProps {
    activeRoomId: string | null;
    activeSpaceId: string | null;
    activeMetaSpace: ActiveMetaSpace | null;
    shouldShowVoiceRoom: boolean;
    presentationGeneration: number;
    onOpenRoomSettings: (roomId: string) => void;
    onOpenVoiceSettings: () => void;
    onAddToSpaceClick: () => void;
    onOpenSpaceSettings: () => void;
    onJoinClick: () => void;
}

export const ActiveMainContent = memo(function ActiveMainContent({
    activeRoomId,
    activeSpaceId,
    activeMetaSpace,
    shouldShowVoiceRoom,
    presentationGeneration,
    onOpenRoomSettings,
    onOpenVoiceSettings,
    onAddToSpaceClick,
    onOpenSpaceSettings,
    onJoinClick,
}: ActiveMainContentProps) {
    if (activeRoomId && shouldShowVoiceRoom) {
        return (
            <VoiceRoomView
                key={activeRoomId}
                roomId={activeRoomId}
                onOpenRoomSettings={onOpenRoomSettings}
                onOpenVoiceSettings={onOpenVoiceSettings}
                chatContent={({ onClose }) => (
                    <ChatView
                        key={activeRoomId}
                        roomId={activeRoomId}
                        presentationGeneration={presentationGeneration}
                        onOpenRoomSettings={onOpenRoomSettings}
                        memberListMode="compact-top"
                        headerVariant="voice-panel"
                        onClosePanel={onClose}
                    />
                )}
            />
        );
    }

    if (activeRoomId) {
        return (
            <ChatView
                key={activeRoomId}
                roomId={activeRoomId}
                presentationGeneration={presentationGeneration}
                onOpenRoomSettings={onOpenRoomSettings}
            />
        );
    }

    if (activeSpaceId) {
        return (
            <SpacePage
                onAddToSpaceClick={onAddToSpaceClick}
                onOpenSettings={onOpenSpaceSettings}
            />
        );
    }

    if (activeMetaSpace === "otherRooms") {
        return <OtherRoomsEmptyState onJoinClick={onJoinClick} />;
    }

    return <Inbox onJoinClick={onJoinClick} />;
});
