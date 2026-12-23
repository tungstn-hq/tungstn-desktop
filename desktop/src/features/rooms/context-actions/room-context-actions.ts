import { Bell, BellOff, Copy, LogOut, Settings, UserPlus } from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import type { ContextAction } from "@/components/context-actions/context-action-types";
import { setRoomNotificationSetting } from "@/core/bridge/rooms";
import type { RoomNotificationModeSetting, RoomSummary } from "@/core/types";
import { useContextActionHost } from "@/features/context-actions";
import { writeClipboardText } from "@/lib/clipboard";
import { roomAddress } from "@/lib/matrix-address";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";

export interface RoomContextActionsOptions {
    enabled?: boolean;
    canInvite?: boolean;
    canLeave?: boolean;
}

export function useRoomContextActions(
    room: RoomSummary,
    options: RoomContextActionsOptions = {},
): ContextAction[] {
    const { t } = useTranslation();
    const host = useContextActionHost();
    const fetchRooms = useRoomStore((state) => state.fetchRooms);
    const fetchSpaces = useSpaceStore((state) => state.fetchSpaces);
    const enabled = options.enabled ?? true;
    const canInvite = enabled && (options.canInvite ?? room.can_invite);
    const canLeave = enabled && (options.canLeave ?? true);
    const canManageNotifications = enabled && room.membership === "Joined";
    const canOpenSettings = enabled && host.canOpenRoomSettings;
    const address = roomAddress(room);
    const nextNotificationMode: RoomNotificationModeSetting =
        room.push_rule === "DontNotify" ? "Default" : "DontNotify";
    const notificationLabel = room.push_rule === "DontNotify"
        ? t("roomList.room.actions.useDefaultNotifications", { defaultValue: "Use default notifications" })
        : t("roomList.room.actions.muteRoom", { defaultValue: "Mute room" });
    const hasPrimaryActions = Boolean(canInvite || canOpenSettings || canManageNotifications);
    const actions: ContextAction[] = [];

    if (address) {
        actions.push({
            kind: "item",
            id: "room.copy-address",
            label: t("roomList.room.actions.copyAddress", { defaultValue: "Copy Room Address" }),
            icon: Copy,
            onSelect: () => {
                void writeClipboardText(address).catch(() => {
                    toast.error(t("common.errors.copyFailed", { defaultValue: "Could not copy to clipboard. Please try again." }));
                });
            },
        });
        actions.push({ kind: "separator", id: "room.after-copy" });
    }

    if (canInvite) {
        actions.push({
            kind: "item",
            id: "room.invite",
            label: t("invite.actions.roomInvite", { defaultValue: "Invite to room" }),
            icon: UserPlus,
            onSelect: () => host.openInviteDialog({ kind: "room", room }),
        });
    }

    if (canOpenSettings) {
        actions.push({
            kind: "item",
            id: "room.open-settings",
            label: t("roomList.room.actions.editRoom", { defaultValue: "Edit Room" }),
            icon: Settings,
            onSelect: () => host.openRoomSettings(room),
        });
    }

    if (canManageNotifications) {
        actions.push({
            kind: "item",
            id: "room.notifications",
            label: notificationLabel,
            icon: room.push_rule === "DontNotify" ? Bell : BellOff,
            onSelect: () => {
                void setRoomNotificationSetting(room.client_id, room.room_id, nextNotificationMode)
                    .then(() => Promise.all([
                        fetchRooms(room.client_id),
                        fetchSpaces(room.client_id),
                    ]))
                    .catch((error) => {
                        toast.error(error instanceof Error ? error.message : String(error));
                    });
            },
        });
    }

    if (canLeave && hasPrimaryActions) {
        actions.push({ kind: "separator", id: "room.before-leave" });
    }

    if (canLeave) {
        actions.push({
            kind: "item",
            id: "room.leave",
            label: t("roomList.room.actions.leaveRoom", { defaultValue: "Leave Room" }),
            icon: LogOut,
            variant: "destructive",
            onSelect: () => host.openLeaveRoomDialog(room),
        });
    }

    return actions;
}
