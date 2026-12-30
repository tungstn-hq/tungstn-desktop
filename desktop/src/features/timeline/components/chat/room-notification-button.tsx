import type { TFunction } from "i18next";
import { Bell, BellOff, MessageCircle, RotateCcw } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuRadioGroup,
    DropdownMenuRadioItem,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { SimpleTooltip } from "@/components/ui/tooltip";
import type { PushRule, RoomNotificationModeSetting, RoomSummary } from "@/core/types";
import { roomUnreadKey, useNotificationStore } from "@/stores/notification-store";

interface RoomNotificationButtonProps {
    room: RoomSummary;
    size: "icon-sm" | "icon-md";
    iconClassName: string;
    className: string;
}

function tooltipLabelForPushRule(
    t: TFunction,
    rule: PushRule,
): string {
    switch (rule) {
        case "DontNotify":
            return t("timeline.roomHeader.actions.notificationsMuted", {
                defaultValue: "Notifications: Muted",
            });
        case "MentionsOnly":
            return t("timeline.roomHeader.actions.notificationsMentionsOnly", {
                defaultValue: "Notifications: Mentions only",
            });
        case "Notify":
            return t("timeline.roomHeader.actions.notificationsAll", {
                defaultValue: "Notifications: All messages",
            });
    }
}

export function RoomNotificationButton({
    room,
    size,
    iconClassName,
    className,
}: RoomNotificationButtonProps) {
    const { t } = useTranslation();
    const roomKey = roomUnreadKey(room.client_id, room.room_id);
    const saving = useNotificationStore(
        (state) => state.pendingRoomNotifications[roomKey] === true,
    );
    const setRoomNotificationSetting = useNotificationStore(
        (state) => state.setRoomNotificationSetting,
    );

    if (room.membership !== "Joined") {
        return null;
    }

    const isMuted = room.push_rule === "DontNotify";
    const label = tooltipLabelForPushRule(t, room.push_rule);

    const handleSelectMode = (mode: RoomNotificationModeSetting) => {
        if (saving) return;
        void setRoomNotificationSetting(room.client_id, room.room_id, mode);
    };

    return (
        <DropdownMenu>
            <SimpleTooltip content={label}>
                <DropdownMenuTrigger asChild>
                    <Button
                        type="button"
                        variant="ghost"
                        size={size}
                        data-slot="room-header-notifications-button"
                        data-push-rule={room.push_rule}
                        className={className}
                        aria-label={label}
                    >
                        {isMuted
                            ? <BellOff className={iconClassName} aria-hidden="true" />
                            : <Bell className={iconClassName} aria-hidden="true" />}
                    </Button>
                </DropdownMenuTrigger>
            </SimpleTooltip>
            <DropdownMenuContent align="end" className="min-w-48">
                <DropdownMenuRadioGroup
                    value={room.push_rule}
                    onValueChange={(value) => {
                        if (value === "Notify" || value === "MentionsOnly" || value === "DontNotify") {
                            handleSelectMode(value);
                        }
                    }}
                >
                    <DropdownMenuRadioItem
                        value="Notify"
                        disabled={saving || room.push_rule === "Notify"}
                    >
                        <Bell className="size-4" aria-hidden="true" />
                        <span>{t("notifications.submenu.allMessages", { defaultValue: "All messages" })}</span>
                    </DropdownMenuRadioItem>
                    <DropdownMenuRadioItem
                        value="MentionsOnly"
                        disabled={saving || room.push_rule === "MentionsOnly"}
                    >
                        <MessageCircle className="size-4" aria-hidden="true" />
                        <span>{t("notifications.submenu.mentionsOnly", { defaultValue: "Mentions only" })}</span>
                    </DropdownMenuRadioItem>
                    <DropdownMenuRadioItem
                        value="DontNotify"
                        disabled={saving || room.push_rule === "DontNotify"}
                    >
                        <BellOff className="size-4" aria-hidden="true" />
                        <span>{t("notifications.submenu.mute", { defaultValue: "Mute" })}</span>
                    </DropdownMenuRadioItem>
                </DropdownMenuRadioGroup>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                    disabled={saving}
                    onSelect={() => handleSelectMode("Default")}
                >
                    <RotateCcw className="size-4" aria-hidden="true" />
                    <span>{t("notifications.submenu.useDefault", { defaultValue: "Use default" })}</span>
                </DropdownMenuItem>
            </DropdownMenuContent>
        </DropdownMenu>
    );
}
