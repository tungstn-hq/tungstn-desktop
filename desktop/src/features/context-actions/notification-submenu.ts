import type { TFunction } from "i18next";
import { Bell, BellOff, MessageCircle, RotateCcw, type LucideIcon } from "lucide-react";
import type {
    ContextAction,
    ContextActionRadioOption,
    ContextActionSubmenu,
} from "@/components/context-actions/context-action-types";
import type {
    PushRule,
    RoomNotificationModeSetting,
    SpaceNotificationMode,
} from "@/core/types";

export interface NotificationSubmenuPendingState {
    mode: RoomNotificationModeSetting;
    completedRooms: number;
    totalRooms: number;
}

export interface BuildNotificationSubmenuOptions {
    id: string;
    t: TFunction;
    mode?: SpaceNotificationMode;
    joinedRoomCount?: number;
    allDefault?: boolean;
    pending?: NotificationSubmenuPendingState | null;
    onSelectMode: (mode: RoomNotificationModeSetting) => void;
}

export function pushRuleToNotificationMode(rule: PushRule): SpaceNotificationMode {
    switch (rule) {
        case "DontNotify":
            return "Muted";
        case "MentionsOnly":
            return "MentionsOnly";
        case "Notify":
            return "AllMessages";
    }
}

function radioValueForMode(mode?: SpaceNotificationMode): string {
    switch (mode) {
        case "AllMessages":
            return "Notify";
        case "MentionsOnly":
            return "MentionsOnly";
        case "Muted":
            return "DontNotify";
        default:
            return "";
    }
}

function triggerIconForMode(mode?: SpaceNotificationMode): LucideIcon {
    if (mode === "Muted") return BellOff;
    if (mode === "MentionsOnly") return MessageCircle;
    return Bell;
}

function statusLabelForSubmenu(
    t: TFunction,
    mode: SpaceNotificationMode | undefined,
    joinedRoomCount: number | undefined,
    pending: NotificationSubmenuPendingState | null | undefined,
): string | null {
    if (pending) {
        if (pending.totalRooms > 0) {
            return t("notifications.submenu.updatingProgress", {
                defaultValue: "Updating {{completed}} / {{total}}…",
                completed: pending.completedRooms,
                total: pending.totalRooms,
            });
        }
        return t("notifications.submenu.updating", {
            defaultValue: "Updating…",
        });
    }

    if (mode === "Mixed") {
        if (joinedRoomCount !== undefined && joinedRoomCount > 0) {
            return t("notifications.submenu.customAcrossRooms", {
                count: joinedRoomCount,
                defaultValue_one: "Custom notifications ({{count}} room)",
                defaultValue_other: "Custom notifications ({{count}} rooms)",
            });
        }
        return t("notifications.submenu.custom", {
            defaultValue: "Custom notifications",
        });
    }

    if (mode === "Empty") {
        return t("notifications.submenu.noJoinedRooms", {
            defaultValue: "No joined rooms",
        });
    }

    return null;
}

export function buildNotificationSubmenu({
    id,
    t,
    mode,
    joinedRoomCount,
    allDefault,
    pending,
    onSelectMode,
}: BuildNotificationSubmenuOptions): ContextActionSubmenu {
    const isEmpty = mode === "Empty";
    const radioValue = radioValueForMode(mode);
    const statusLabel = statusLabelForSubmenu(t, mode, joinedRoomCount, pending);

    const isOptionDisabled = (optionMode: RoomNotificationModeSetting): boolean => {
        if (isEmpty) return true;
        if (pending) return pending.mode === optionMode;
        return radioValue === optionMode;
    };

    const isDefaultDisabled = (): boolean => {
        if (isEmpty) return true;
        if (pending) return pending.mode === "Default";
        return allDefault === true;
    };

    const radioOptions: ContextActionRadioOption[] = [
        {
            value: "Notify",
            label: t("notifications.submenu.allMessages", { defaultValue: "All messages" }),
            icon: Bell,
            disabled: isOptionDisabled("Notify"),
        },
        {
            value: "MentionsOnly",
            label: t("notifications.submenu.mentionsOnly", { defaultValue: "Mentions only" }),
            icon: MessageCircle,
            disabled: isOptionDisabled("MentionsOnly"),
        },
        {
            value: "DontNotify",
            label: t("notifications.submenu.mute", { defaultValue: "Mute" }),
            icon: BellOff,
            disabled: isOptionDisabled("DontNotify"),
        },
    ];

    const items: ContextAction[] = [];

    if (statusLabel) {
        items.push({
            kind: "label",
            id: `${id}.status`,
            label: statusLabel,
        });
    }

    items.push(
        {
            kind: "radio-group",
            id: `${id}.modes`,
            value: radioValue,
            options: radioOptions,
            onValueChange: (value) => {
                if (value === "Notify" || value === "MentionsOnly" || value === "DontNotify") {
                    onSelectMode(value);
                }
            },
        },
        {
            kind: "separator",
            id: `${id}.before-default`,
        },
        {
            kind: "item",
            id: `${id}.default`,
            label: t("notifications.submenu.useDefault", { defaultValue: "Use default" }),
            icon: RotateCcw,
            disabled: isDefaultDisabled(),
            onSelect: () => onSelectMode("Default"),
        },
    );

    return {
        kind: "submenu",
        id,
        label: t("notifications.submenu.label", { defaultValue: "Notifications" }),
        icon: triggerIconForMode(mode),
        badge: mode === "Mixed"
            ? t("notifications.submenu.customBadge", { defaultValue: "Custom" })
            : undefined,
        disabled: isEmpty,
        contentClassName: "min-w-48",
        items,
    };
}
