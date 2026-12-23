import { create } from "zustand";
import type { RoomSummary, SpaceSummary } from "@/core/types";

export type ContextActionInviteTarget =
    | { kind: "room"; room: RoomSummary }
    | { kind: "space"; space: SpaceSummary };

export type ContextActionDialog =
    | { type: "invite"; target: ContextActionInviteTarget }
    | { type: "leave-room"; room: RoomSummary; restoreFocus?: () => void }
    | { type: "leave-space"; space: SpaceSummary };

export interface ContextActionServices {
    onAddToSpace?: (space: SpaceSummary) => void;
    onOpenJoinByAddress?: (address: string) => void;
    onOpenRoomSettings?: (room: RoomSummary) => void;
    onOpenSpaceSettings?: (space: SpaceSummary) => void;
}

interface ContextActionState {
    dialog: ContextActionDialog | null;
    services: ContextActionServices;
    openContextActionDialog: (dialog: ContextActionDialog) => void;
    closeContextActionDialog: () => void;
    setContextActionServices: (services: ContextActionServices) => void;
}

export const useContextActionStore = create<ContextActionState>((set) => ({
    dialog: null,
    services: {},
    openContextActionDialog: (dialog) => set({ dialog }),
    closeContextActionDialog: () => set({ dialog: null }),
    setContextActionServices: (services) => set({ services }),
}));

export function closeContextActionDialog(): void {
    useContextActionStore.getState().closeContextActionDialog();
}
