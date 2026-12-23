import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

export type NotificationBadgeSize = "default" | "sm";

const NOTIFICATION_BADGE_SIZE_CLASSES: Record<NotificationBadgeSize, string> = {
    default: "h-4 min-w-4 px-1 text-xs leading-none",
    sm: "h-3.5 min-w-3.5 px-0.75 text-[0.625rem] leading-none",
};

export function NotificationBadge({
    count,
    size = "default",
    className,
    ...props
}: ComponentProps<"span"> & {
    count: number;
    size?: NotificationBadgeSize;
}) {
    return (
        <span
            data-slot="notification-badge"
            data-size={size}
            className={cn(
                "inline-flex shrink-0 items-center justify-center rounded-full bg-destructive text-center font-bold tabular-nums text-white transition-none",
                NOTIFICATION_BADGE_SIZE_CLASSES[size],
                className,
            )}
            {...props}
        >
            {/* Center the numeral height without the font's extra vertical spacing. */}
            <span className="[text-box-trim:trim-both] [text-box-edge:cap_alphabetic]">
                {count > 99 ? "99+" : count}
            </span>
        </span>
    );
}
