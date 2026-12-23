import { useMemo } from "react";
import type { RoomSummary, SpaceSummary } from "@/core/types";
import type { ContextActionInviteTarget } from "./context-action-store";
import { useContextActionStore } from "./context-action-store";

export function useContextActionHost() {
    const openContextActionDialog = useContextActionStore((state) => state.openContextActionDialog);
    const onAddToSpace = useContextActionStore((state) => state.services.onAddToSpace);
    const onOpenRoomSettings = useContextActionStore((state) => state.services.onOpenRoomSettings);
    const onOpenSpaceSettings = useContextActionStore((state) => state.services.onOpenSpaceSettings);

    return useMemo(() => ({
        canAddToSpace: Boolean(onAddToSpace),
        canOpenRoomSettings: Boolean(onOpenRoomSettings),
        canOpenSpaceSettings: Boolean(onOpenSpaceSettings),
        openContextActionDialog,
        openAddToSpace: (space: SpaceSummary) => {
            onAddToSpace?.(space);
        },
        openInviteDialog: (target: ContextActionInviteTarget) => {
            openContextActionDialog({ type: "invite", target });
        },
        openLeaveRoomDialog: (room: RoomSummary, restoreFocus?: () => void) => {
            openContextActionDialog({ type: "leave-room", room, restoreFocus });
        },
        openLeaveSpaceDialog: (space: SpaceSummary) => {
            openContextActionDialog({ type: "leave-space", space });
        },
        openRoomSettings: (room: RoomSummary) => {
            onOpenRoomSettings?.(room);
        },
        openSpaceSettings: (space: SpaceSummary) => {
            onOpenSpaceSettings?.(space);
        },
    }), [onAddToSpace, onOpenRoomSettings, onOpenSpaceSettings, openContextActionDialog]);
}
