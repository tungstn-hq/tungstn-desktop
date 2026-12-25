import { Bell, BellOff, CheckCheck, Copy, LogOut, Mail, Settings, UserPlus } from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import type { ContextAction } from "@/components/context-actions/context-action-types";
import {
    markRoomAsRead,
    setRoomMarkedUnread,
    setRoomNotificationSetting,
} from "@/core/bridge/rooms";
import { resolveAccountReadReceiptType } from "@/core/preferences/read-receipt-preference";
import type { RoomNotificationModeSetting, RoomSummary } from "@/core/types";
import { useContextActionHost } from "@/features/context-actions";
import { writeClipboardText } from "@/lib/clipboard";
import { roomAddress } from "@/lib/matrix-address";
import { roomUnreadKey, useNotificationStore } from "@/stores/notification-store";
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
    const unreadState = useNotificationStore(
        (state) => state.roomUnread[roomUnreadKey(room.client_id, room.room_id)],
    );
    const enabled = options.enabled ?? true;
    const canInvite = enabled && (options.canInvite ?? room.can_invite);
    const canLeave = enabled && (options.canLeave ?? true);
    const canManageNotifications = enabled && room.membership === "Joined";
    const canManageReadState = enabled && room.membership === "Joined";
    const unreadCount = unreadState?.unread ?? room.unread_count;
    const highlightCount = unreadState?.highlights ?? room.highlight_count;
    const isUnread = unreadCount > 0 || highlightCount > 0 || room.is_marked_unread === true;
    const canOpenSettings = enabled && host.canOpenRoomSettings;
    const address = roomAddress(room);
    const nextNotificationMode: RoomNotificationModeSetting =
        room.push_rule === "DontNotify" ? "Default" : "DontNotify";
    const notificationLabel = room.push_rule === "DontNotify"
        ? t("roomList.room.actions.useDefaultNotifications", { defaultValue: "Use default notifications" })
        : t("roomList.room.actions.muteRoom", { defaultValue: "Mute room" });
    const hasPrimaryActions = Boolean(
        canInvite || canOpenSettings || canManageNotifications || canManageReadState,
    );
    const actions: ContextAction[] = [];

    if (canManageReadState) {
        if (isUnread) {
            actions.push({
                kind: "item",
                id: "room.mark-as-read",
                label: t("roomList.room.actions.markAsRead", { defaultValue: "Mark as Read" }),
                icon: CheckCheck,
                onSelect: () => {
                    void resolveAccountReadReceiptType(room.client_id)
                        .then((receiptType) => markRoomAsRead(room.client_id, room.room_id, receiptType))
                        .catch((error) => {
                            toast.error(error instanceof Error ? error.message : String(error));
                        });
                },
            });
        } else {
            actions.push({
                kind: "item",
                id: "room.mark-as-unread",
                label: t("roomList.room.actions.markAsUnread", { defaultValue: "Mark as Unread" }),
                icon: Mail,
                onSelect: () => {
                    void setRoomMarkedUnread(room.client_id, room.room_id, true)
                        .catch((error) => {
                            toast.error(error instanceof Error ? error.message : String(error));
                        });
                },
            });
        }
    }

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
