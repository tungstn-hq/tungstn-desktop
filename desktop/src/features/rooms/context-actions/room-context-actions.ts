import { CheckCheck, Copy, LogOut, Mail, Settings, UserPlus } from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import type { ContextAction } from "@/components/context-actions/context-action-types";
import {
    markRoomAsRead,
    setRoomMarkedUnread,
} from "@/core/bridge/rooms";
import { resolveAccountReadReceiptType } from "@/core/preferences/read-receipt-preference";
import type { RoomSummary } from "@/core/types";
import {
    buildNotificationSubmenu,
    pushRuleToNotificationMode,
    useContextActionHost,
} from "@/features/context-actions";
import { writeClipboardText } from "@/lib/clipboard";
import { roomAddress } from "@/lib/matrix-address";
import { roomUnreadKey, useNotificationStore } from "@/stores/notification-store";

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
    const roomKey = roomUnreadKey(room.client_id, room.room_id);
    const unreadState = useNotificationStore((state) => state.roomUnread[roomKey]);
    const isNotificationPending = useNotificationStore(
        (state) => state.pendingRoomNotifications[roomKey] === true,
    );
    const setRoomNotificationSetting = useNotificationStore(
        (state) => state.setRoomNotificationSetting,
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
        actions.push(buildNotificationSubmenu({
            id: "room.notifications",
            t,
            mode: pushRuleToNotificationMode(room.push_rule),
            onSelectMode: (mode) => {
                if (isNotificationPending) return;
                void setRoomNotificationSetting(room.client_id, room.room_id, mode);
            },
        }));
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
