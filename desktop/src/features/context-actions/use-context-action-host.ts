import { useMemo } from "react";
import type { RoomSummary, SpaceSummary } from "@/core/types";
import type { ContextActionInviteTarget } from "./context-action-store";
import { useContextActionStore } from "./context-action-store";

export function useContextActionHost() {
    const openContextActionDialog = useContextActionStore((state) => state.openContextActionDialog);
    const onAddToSpace = useContextActionStore((state) => state.services.onAddToSpace);
    const onOpenJoinByAddress = useContextActionStore((state) => state.services.onOpenJoinByAddress);
    const onOpenRoomSettings = useContextActionStore((state) => state.services.onOpenRoomSettings);
    const onOpenSpaceSettings = useContextActionStore((state) => state.services.onOpenSpaceSettings);

    return useMemo(() => ({
        canAddToSpace: Boolean(onAddToSpace),
        canOpenJoinByAddress: Boolean(onOpenJoinByAddress),
        canOpenRoomSettings: Boolean(onOpenRoomSettings),
        canOpenSpaceSettings: Boolean(onOpenSpaceSettings),
        openContextActionDialog,
        openAddToSpace: (space: SpaceSummary) => {
            onAddToSpace?.(space);
        },
        openJoinByAddress: (address: string) => {
            onOpenJoinByAddress?.(address);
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
    }), [onAddToSpace, onOpenJoinByAddress, onOpenRoomSettings, onOpenSpaceSettings, openContextActionDialog]);
}
