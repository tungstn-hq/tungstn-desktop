import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { leaveRoom } from "@/core/bridge/rooms";
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { InvitePeopleDialog } from "@/features/invites";
import { useRoomStore } from "@/stores/room-store";
import { useClientStore } from "@/stores/client-store";
import { useSpaceStore } from "@/stores/space-store";
import { useContextActionStore } from "./context-action-store";
import type { ContextActionDialog, ContextActionServices } from "./context-action-store";

export type ContextActionHostProps = ContextActionServices;

export function ContextActionHost({
    onAddToSpace,
    onOpenJoinByAddress,
    onOpenRoomSettings,
    onOpenSpaceSettings,
}: ContextActionHostProps) {
    const { t } = useTranslation();
    const dialog = useContextActionStore((state) => state.dialog);
    const closeDialog = useContextActionStore((state) => state.closeContextActionDialog);
    const setServices = useContextActionStore((state) => state.setContextActionServices);
    const [failure, setFailure] = useState<{ dialog: ContextActionDialog; message: string } | null>(null);
    const leaveError = failure && failure.dialog === dialog ? failure.message : null;
    const leavePending = useRef(false);
    const focusAfterCancel = useRef<(() => void) | undefined>(undefined);
    const [isLeaving, setIsLeaving] = useState(false);

    useEffect(() => {
        setServices({ onAddToSpace, onOpenJoinByAddress, onOpenRoomSettings, onOpenSpaceSettings });
        return () => setServices({});
    }, [onAddToSpace, onOpenJoinByAddress, onOpenRoomSettings, onOpenSpaceSettings, setServices]);

    const handleCloseRequest = (open: boolean) => {
        if (open || leavePending.current) return;
        if (dialog?.type === "leave-room") focusAfterCancel.current = dialog.restoreFocus;
        closeDialog();
    };

    const handleConfirmLeave = async () => {
        if (!dialog || dialog.type === "invite" || leavePending.current) return;

        const clientId = dialog.type === "leave-room" ? dialog.room.client_id : dialog.space.client_id;
        const roomId = dialog.type === "leave-room" ? dialog.room.room_id : dialog.space.space_id;
        leavePending.current = true;
        setIsLeaving(true);
        setFailure(null);
        try {
            await leaveRoom(clientId, roomId);
            if (useClientStore.getState().activeClientId === clientId) {
                const rooms = useRoomStore.getState();
                const spaces = useSpaceStore.getState();
                if (dialog.type === "leave-room" && rooms.activeRoomId === roomId) rooms.setActiveRoom(null);
                if (dialog.type === "leave-space" && spaces.activeSpaceId === roomId) {
                    spaces.setActiveSpace(null);
                    rooms.setActiveRoom(null);
                }
                await Promise.all([rooms.fetchRooms(clientId), spaces.fetchSpaces(clientId)]);
            }
            if (useContextActionStore.getState().dialog === dialog) closeDialog();
        } catch (error) {
            setFailure({ dialog, message: error instanceof Error ? error.message : String(error) });
        } finally {
            leavePending.current = false;
            setIsLeaving(false);
        }
    };

    const inviteTarget = dialog?.type === "invite" ? dialog.target : null;
    const inviteRoom = inviteTarget?.kind === "room" ? inviteTarget.room : null;
    const inviteSpace = inviteTarget?.kind === "space" ? inviteTarget.space : null;
    const leaveRoomTarget = dialog?.type === "leave-room" ? dialog.room : null;
    const leaveSpaceTarget = dialog?.type === "leave-space" ? dialog.space : null;

    return (
        <>
            <InvitePeopleDialog
                open={inviteTarget !== null}
                onOpenChange={(open) => {
                    if (!open) closeDialog();
                }}
                clientId={inviteRoom?.client_id ?? inviteSpace?.client_id ?? ""}
                roomId={inviteRoom?.room_id ?? inviteSpace?.space_id ?? ""}
                targetLabel={
                    inviteRoom?.display_name.trim()
                    || inviteRoom?.room_id
                    || inviteSpace?.display_name.trim()
                    || inviteSpace?.space_id
                    || ""
                }
                variant={inviteSpace ? "space" : "room"}
            />

            <AlertDialog open={leaveRoomTarget !== null} onOpenChange={handleCloseRequest}>
                <AlertDialogContent size="sm" onCloseAutoFocus={event => {
                    const restore = focusAfterCancel.current;
                    focusAfterCancel.current = undefined;
                    if (restore && !useContextActionStore.getState().dialog) {
                        event.preventDefault();
                        restore();
                    }
                }}>
                    <AlertDialogHeader>
                        <AlertDialogTitle>
                            {t("roomList.room.leaveDialog.title", {
                                roomName: leaveRoomTarget?.display_name.trim() || leaveRoomTarget?.room_id || "",
                                defaultValue: "Leave {{roomName}}?",
                            })}
                        </AlertDialogTitle>
                        <AlertDialogDescription>
                            {t("roomList.room.leaveDialog.description", {
                                defaultValue: "This room will be removed from your room list. You may need an invite to join again.",
                            })}
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    {leaveError && (
                        <div className="rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive" role="alert">
                            {leaveError}
                        </div>
                    )}
                    <AlertDialogFooter>
                        <AlertDialogCancel disabled={isLeaving}>
                            {t("common.actions.cancel", { defaultValue: "Cancel" })}
                        </AlertDialogCancel>
                        <AlertDialogAction
                            variant="destructive"
                            disabled={isLeaving}
                            onClick={(event) => {
                                event.preventDefault();
                                void handleConfirmLeave();
                            }}
                        >
                            {isLeaving
                                ? t("roomList.room.leaveDialog.leaving", { defaultValue: "Leaving..." })
                                : t("roomList.room.leaveDialog.action", { defaultValue: "Leave Room" })}
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>

            <AlertDialog open={leaveSpaceTarget !== null} onOpenChange={handleCloseRequest}>
                <AlertDialogContent size="sm">
                    <AlertDialogHeader>
                        <AlertDialogTitle>
                            {t("spaceSettings.leaveDialog.title", {
                                spaceName: leaveSpaceTarget?.display_name.trim() || leaveSpaceTarget?.space_id || "",
                                defaultValue: "Leave {{spaceName}}?",
                            })}
                        </AlertDialogTitle>
                        <AlertDialogDescription>
                            {t("spaceSettings.leaveDialog.description", {
                                defaultValue: "This space will be removed from your space list. You may need an invite to join again.",
                            })}
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    {leaveError && (
                        <div className="rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive" role="alert">
                            {leaveError}
                        </div>
                    )}
                    <AlertDialogFooter>
                        <AlertDialogCancel disabled={isLeaving}>
                            {t("common.actions.cancel", { defaultValue: "Cancel" })}
                        </AlertDialogCancel>
                        <AlertDialogAction
                            variant="destructive"
                            disabled={isLeaving}
                            onClick={(event) => {
                                event.preventDefault();
                                void handleConfirmLeave();
                            }}
                        >
                            {isLeaving
                                ? t("spaceSettings.leave.leaving", { defaultValue: "Leaving..." })
                                : t("spaceSettings.leave.action", { defaultValue: "Leave Space" })}
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        </>
    );
}
