import type { ReactNode } from "react";
import { ContextMenuSurface } from "@/components/context-actions/context-menu-surface";
import type { ContextAction } from "@/components/context-actions/context-action-types";
import type { RoomSummary } from "@/core/types";
import { useRoomContextActions, type RoomContextActionsOptions } from "./room-context-actions";

export function RoomContextMenu({
    children,
    enabled,
    leadingActions = [],
    room,
    canInvite,
    canLeave,
}: {
    children: ReactNode;
    leadingActions?: ContextAction[];
    room: RoomSummary;
} & RoomContextActionsOptions) {
    const roomActions = useRoomContextActions(room, { enabled, canInvite, canLeave });
    const actions = leadingActions.length > 0 && roomActions.length > 0
        ? [...leadingActions, { kind: "separator" as const, id: "room.after-leading-actions" }, ...roomActions]
        : [...leadingActions, ...roomActions];

    return (
        <ContextMenuSurface actions={actions}>
            {children}
        </ContextMenuSurface>
    );
}
