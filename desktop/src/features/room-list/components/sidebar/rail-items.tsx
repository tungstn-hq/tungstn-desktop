import type { TFunction } from "i18next";
import type { ReactNode } from "react";
import { GripVertical } from "lucide-react";
import { useTranslation } from "react-i18next";
import { SortableItemHandle } from "@/components/ui/sortable";
import { AvatarInteractionTrigger } from "@/components/avatar-motion";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { NotificationBadge } from "@/components/ui/notification-badge";
import {
    Tooltip,
    TooltipContent,
    TooltipTrigger,
} from "@/components/ui/tooltip";
import type { SpaceNotificationMode } from "@/core/types";
import { cn } from "@/lib/utils";
import { spaceRailAvatarColor } from "@/shared/avatar-gradient";

export { spaceRailAvatarColor };

const HOME_UNREAD_BADGE_LIMIT = 99;

export const SPACE_RAIL_ITEM_GAP_CLASS = "gap-2";
export const SPACE_RAIL_PADDING_CLASS = "py-1";
export const SPACE_RAIL_PREVIEW_GAP_CLASS = "gap-1";
export const SPACE_RAIL_ITEM_CLASS = "flex w-full justify-center";
export const SPACE_RAIL_BUTTON_TRANSITION_CLASS =
    "transition-[border-radius,background-color,border-color,color,box-shadow] duration-150 ease-out motion-reduce:transition-none";

export function formatHomeUnreadCount(count: number): string {
    return count > HOME_UNREAD_BADGE_LIMIT ? `${HOME_UNREAD_BADGE_LIMIT}+` : String(count);
}

export type RailBadgeSurface = "container" | "sidebar";
export type RailBadgeCorner = "squircle" | "circle";

const RAIL_BADGE_HOVER_GLIDE_CLASS =
    "translate-x-0 translate-y-0 transition-transform duration-150 ease-out motion-reduce:transition-none group-hover/rail-button:translate-x-0.25 group-hover/rail-button:-translate-y-0.25";

function railCountBadgePositionClass(
    corner: RailBadgeCorner,
    bordered: boolean,
): string {
    // Center the 14px (h-3.5, half=7px) badge on the 44px icon's 45-degree outer corner edge:
    // - squircle (rounded-2xl r=16px, edge ~4.7px; collapsed folder r=12px + 1px inset, edge ~4.5px): 5px inset
    // - circle (rounded-xl r=20px, edge ~5.9px): 6px inset, gliding 1px outward on hover:rounded-2xl
    // Bordered buttons (1px border) inset their absolute-positioning padding box by 1px.
    if (corner === "circle") {
        return cn(
            bordered ? "-right-0.5 -top-0.5" : "-right-0.25 -top-0.25",
            RAIL_BADGE_HOVER_GLIDE_CLASS,
        );
    }
    return bordered ? "-right-0.75 -top-0.75" : "-right-0.5 -top-0.5";
}

function railUnreadDotPositionClass(
    corner: RailBadgeCorner,
    bordered: boolean,
): string {
    // Align the 8px (size-2, half=4px) dot to the same 5px / 6px corner-edge intersection point.
    if (corner === "circle") {
        return cn(
            bordered ? "right-0.25 top-0.25" : "right-0.5 top-0.5",
            RAIL_BADGE_HOVER_GLIDE_CLASS,
        );
    }
    return bordered ? "right-0 top-0" : "right-0.25 top-0.25";
}

export function HomeUnreadBadge({
    count,
    surface = "sidebar",
    corner = "squircle",
    bordered = false,
}: {
    count: number;
    surface?: RailBadgeSurface;
    corner?: RailBadgeCorner;
    bordered?: boolean;
}) {
    return (
        <NotificationBadge
            count={count}
            size="sm"
            data-slot="rail-notification-badge"
            data-surface={surface}
            data-corner={corner}
            className={cn(
                "pointer-events-none absolute shadow-sm ring-2",
                surface === "container" ? "ring-card" : "ring-sidebar",
                railCountBadgePositionClass(corner, bordered),
            )}
        />
    );
}

export function RailUnreadDot({
    surface = "sidebar",
    corner = "squircle",
    bordered = false,
}: {
    surface?: RailBadgeSurface;
    corner?: RailBadgeCorner;
    bordered?: boolean;
}) {
    return (
        <span
            data-slot="rail-unread-badge"
            data-surface={surface}
            data-corner={corner}
            className={cn(
                "pointer-events-none absolute size-2 rounded-full bg-primary ring-2",
                surface === "container" ? "ring-card" : "ring-sidebar",
                railUnreadDotPositionClass(corner, bordered),
            )}
            aria-hidden
        />
    );
}

function spaceNotificationTooltipStatus(
    t: TFunction,
    mode?: SpaceNotificationMode,
): string | null {
    switch (mode) {
        case "Muted":
            return t("roomList.spaces.notificationStatus.muted", { defaultValue: "Muted" });
        case "MentionsOnly":
            return t("roomList.spaces.notificationStatus.mentionsOnly", { defaultValue: "Mentions only" });
        default:
            return null;
    }
}

export function SpaceRailTooltipLabel({
    name,
    notificationMode,
}: {
    name: string;
    notificationMode?: SpaceNotificationMode;
}) {
    const { t } = useTranslation();
    const status = spaceNotificationTooltipStatus(t, notificationMode);
    if (!status) {
        return <span className="font-semibold">{name}</span>;
    }
    return (
        <div
            data-slot="space-rail-tooltip-label"
            className="flex flex-col items-start text-left leading-snug"
        >
            <span className="font-semibold text-secondary-foreground">{name}</span>
            <span
                data-slot="space-rail-tooltip-status"
                className="text-[11px] font-normal text-muted-foreground"
            >
                {status}
            </span>
        </div>
    );
}

export function RailTooltip({ label, children }: { label: ReactNode; children: ReactNode }) {
    return (
        <Tooltip>
            <TooltipTrigger asChild>{children}</TooltipTrigger>
            <TooltipContent side="right" align="center" sideOffset={10} motion="rail">
                {label}
            </TooltipContent>
        </Tooltip>
    );
}

export function RailStateIndicator({
    isActive,
    hasUnread,
}: {
    isActive: boolean;
    hasUnread: boolean;
}) {
    let state: "active" | "unread" | "idle" = "idle";
    if (isActive) state = "active";
    else if (hasUnread) state = "unread";
    const stateClass = {
        active: "h-8 translate-x-0",
        unread: "h-2 translate-x-0",
        idle: "h-0 -translate-x-1/2",
    }[state];
    const interactiveClass = state === "active"
        ? undefined
        : "group-hover/rail-item:h-4 group-hover/rail-item:translate-x-0 group-focus-within/rail-item:h-4 group-focus-within/rail-item:translate-x-0";

    return (
        <span
            data-slot="rail-state-indicator"
            data-state={state}
            className={cn(
                "pointer-events-none absolute left-0 top-1/2 w-1 -translate-y-1/2 rounded-r-full bg-foreground transition-[height,transform] duration-150 ease-out motion-reduce:transition-none",
                stateClass,
                interactiveClass,
            )}
            aria-hidden
        />
    );
}

export function SystemRailIcon({
    icon,
    isActive,
    title,
    unreadCount,
    highlightCount,
    onClick,
}: {
    icon: ReactNode;
    isActive: boolean;
    title: string;
    unreadCount: number;
    highlightCount: number;
    onClick: () => void;
}) {
    const hasUnread = unreadCount > 0 || highlightCount > 0;

    return (
        <div className="group/rail-item relative flex w-full items-center justify-center">
            <RailStateIndicator isActive={isActive} hasUnread={hasUnread} />
            <RailTooltip label={title}>
                <Button
                    type="button"
                    variant="rail"
                    data-active={isActive}
                    aria-current={isActive ? "page" : undefined}
                    onClick={onClick}
                    aria-label={title}
                    className={cn(
                        "group/rail-button relative h-11 w-11 border p-0",
                        SPACE_RAIL_BUTTON_TRANSITION_CLASS,
                        isActive
                            ? "rounded-2xl border-primary"
                            : "rounded-xl border-border/70 bg-card text-muted-foreground hover:rounded-2xl",
                    )}
                >
                    {icon}
                    {highlightCount > 0 && (
                        <HomeUnreadBadge
                            count={highlightCount}
                            corner={isActive ? "squircle" : "circle"}
                            bordered
                        />
                    )}
                </Button>
            </RailTooltip>
        </div>
    );
}

interface NavIconProps {
    id: string;
    name: string;
    avatarUrl: string | null;
    clientId?: string | null;
    showAvatar?: boolean;
    isActive: boolean;
    highlightCount: number;
    unreadCount: number;
    showUnreadDot?: boolean;
    notificationMode?: SpaceNotificationMode;
    badgeSurface?: RailBadgeSurface;
    cornerAction?: {
        label: string;
        icon: ReactNode;
        expanded?: boolean;
        controls?: string;
        onClick: () => void;
    };
    onClick: () => void;
}

export function NavIcon({
    id,
    name,
    avatarUrl,
    clientId,
    showAvatar = true,
    isActive,
    highlightCount,
    unreadCount,
    showUnreadDot = true,
    notificationMode,
    badgeSurface = "sidebar",
    cornerAction,
    onClick,
}: NavIconProps) {
    const bg = spaceRailAvatarColor(id);
    const hasUnread = unreadCount > 0 || highlightCount > 0;
    const isMuted = notificationMode === "Muted";
    const corner: RailBadgeCorner = isActive ? "squircle" : "circle";

    return (
        <div className="group/rail-item relative flex w-full items-center justify-center">
            <RailStateIndicator isActive={isActive} hasUnread={hasUnread} />

            <RailTooltip label={<SpaceRailTooltipLabel name={name} notificationMode={notificationMode} />}>
                <AvatarInteractionTrigger>
                    <Button
                        type="button"
                        variant="rail"
                        onClick={onClick}
                        aria-current={isActive ? "page" : undefined}
                        aria-label={name}
                        className={cn(
                            "group group/rail-button relative h-11 w-11 shrink-0 p-0",
                            SPACE_RAIL_BUTTON_TRANSITION_CLASS,
                            isActive ? "rounded-2xl" : "rounded-xl hover:rounded-2xl",
                        )}
                    >
                        <Avatar
                            className="isolate"
                            appearance="space-rail"
                            src={showAvatar ? avatarUrl : null}
                            alt={name}
                            fallback={name}
                            fallbackColor={bg}
                            clientId={clientId}
                            size="sm"
                        />

                        {highlightCount > 0 && (
                            <HomeUnreadBadge
                                count={highlightCount}
                                surface={badgeSurface}
                                corner={corner}
                            />
                        )}
                        {showUnreadDot && highlightCount === 0 && !isMuted && unreadCount > 0 && (
                            <RailUnreadDot
                                surface={badgeSurface}
                                corner={corner}
                            />
                        )}
                    </Button>
                </AvatarInteractionTrigger>
            </RailTooltip>

            {cornerAction && (
                <RailTooltip label={cornerAction.label}>
                    <Button
                        type="button"
                        variant="rail"
                        onClick={cornerAction.onClick}
                        aria-label={cornerAction.label}
                        aria-expanded={cornerAction.expanded}
                        aria-controls={cornerAction.controls}
                        data-slot="nav-icon-corner-action"
                        data-surface={badgeSurface}
                        className="absolute -bottom-0.5 left-1/2 z-10 ml-1.5 size-5 rounded-full bg-background p-0 text-muted-foreground shadow-sm ring-2 ring-sidebar transition-[background-color,color,opacity,transform] duration-150 ease-out motion-reduce:transition-none"
                    >
                        {cornerAction.icon}
                    </Button>
                </RailTooltip>
            )}
        </div>
    );
}

// Pointer dragging uses the whole item; this activator appears on keyboard focus
// so Enter/Space on the destination remains navigation. It does not affect layout.
export function SpaceRailReorderHandle({ name }: { name: string }) {
    const { t } = useTranslation();
    return (
        <SortableItemHandle asChild>
            <Button
                variant="rail"
                size="icon-xs"
                aria-label={t("roomList.spaces.reorder", { defaultValue: "Reorder {{name}}", name })}
                className="pointer-events-none absolute left-1 top-0 z-20 size-5 rounded-full bg-card p-0 opacity-0 shadow-sm transition-opacity duration-150 ease-out motion-reduce:transition-none focus-visible:pointer-events-auto focus-visible:opacity-100"
            >
                <GripVertical className="size-3" aria-hidden="true" />
            </Button>
        </SortableItemHandle>
    );
}
