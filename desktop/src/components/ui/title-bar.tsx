/**
 * TitleBar — native-feeling draggable title bar for the frameless window.
 *
 * On macOS the native traffic light buttons (close/minimise/fullscreen) sit
 * in the top-left corner; this bar acts as their drag region and shows the
 * active space name centred in the remaining space.
 */

import type { CSSProperties, ReactNode } from "react";
import { Maximize2, Minus, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useSpaceStore } from "@/stores/space-store";
import { cn } from "@/lib/utils";
import {
    closeWindow,
    maximizeWindow,
    minimizeWindow,
} from "@/core/platform/window-controls";
import { SimpleTooltip } from "@/components/ui/tooltip";
import { Separator } from "@/components/ui/separator";

/** Width reserved for the macOS traffic light buttons. */
const TRAFFIC_LIGHTS_WIDTH = 72;
const DRAG_STYLE = { WebkitAppRegion: "drag" } as CSSProperties;
const NO_DRAG_STYLE = { WebkitAppRegion: "no-drag" } as CSSProperties;

export function TitleBar({ leading, actions }: { leading?: ReactNode; actions?: ReactNode }) {
    const { t } = useTranslation();
    const activeSpaceId = useSpaceStore((s) => s.activeSpaceId);
    const activeMetaSpace = useSpaceStore((s) => s.activeMetaSpace);
    const spaces = useSpaceStore((s) => s.spaces);
    const isApple = isApplePlatform();

    const activeSpace = activeSpaceId
        ? spaces.find((s) => s.space_id === activeSpaceId) ?? null
        : null;

    const title = activeMetaSpace === "otherRooms"
        ? t("roomList.sidebar.otherRooms", { defaultValue: "Other rooms" })
        : activeSpace?.display_name ?? "Friends & Direct Messages";

    return (
        <div
            data-slot="title-bar"
            className="relative grid h-9 w-full shrink-0 grid-cols-[1fr_minmax(0,auto)_1fr] items-center bg-transparent"
            style={DRAG_STYLE}
        >
            <div className="flex shrink-0 items-center justify-self-start">
                {isApple && <div style={{ width: TRAFFIC_LIGHTS_WIDTH }} className="shrink-0" />}
                {leading && (
                    <div
                        data-slot="title-bar-leading"
                        style={NO_DRAG_STYLE}
                        className={cn(
                            "flex shrink-0 items-center gap-1",
                            isApple ? "px-2" : "w-17.5 justify-center",
                        )}
                    >
                        {leading}
                    </div>
                )}
            </div>

            <span
                data-slot="title-bar-title"
                className="min-w-0 max-w-full truncate px-3 text-center text-xs font-medium text-muted-foreground select-none pointer-events-none"
            >
                {title}
            </span>

            <div className="flex shrink-0 items-center justify-self-end">
                {actions && (
                    <div className="flex shrink-0 items-center gap-1 px-2" style={NO_DRAG_STYLE}>
                        {actions}
                        {!isApple && (
                            <Separator orientation="vertical" className="ml-1 first:hidden data-[orientation=vertical]:h-4" />
                        )}
                    </div>
                )}

                {!isApple && (
                    <div className="flex shrink-0" style={NO_DRAG_STYLE}>
                        <TitleBarButton
                            label={t("common.actions.minimize", { defaultValue: "Minimize" })}
                            onClick={minimizeWindow}
                        >
                            <Minus className="h-3.5 w-3.5" />
                        </TitleBarButton>
                        <TitleBarButton
                            label={t("common.actions.maximize", { defaultValue: "Maximize" })}
                            onClick={maximizeWindow}
                        >
                            <Maximize2 className="h-3.5 w-3.5" />
                        </TitleBarButton>
                        <TitleBarButton
                            label={t("common.actions.close", { defaultValue: "Close" })}
                            onClick={closeWindow}
                            destructive
                        >
                            <X className="h-3.5 w-3.5" />
                        </TitleBarButton>
                    </div>
                )}
            </div>
        </div>
    );
}

function TitleBarButton({
    children,
    destructive = false,
    label,
    onClick,
}: {
    children: ReactNode;
    destructive?: boolean;
    label: string;
    onClick: () => void;
}) {
    // Reviewed native-button exception: frameless-window controls require exact
    // platform dimensions and an Electron no-drag region.
    return (
        <SimpleTooltip content={label}>
            <button
                type="button"
                aria-label={label}
                className={cn(
                    "flex h-9 w-11 items-center justify-center rounded-none bg-transparent text-muted-foreground transition-none focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                    destructive
                        ? "hover:bg-destructive hover:text-destructive-foreground"
                        : "hover:bg-sidebar-accent hover:text-sidebar-foreground",
                )}
                onClick={onClick}
                style={NO_DRAG_STYLE}
            >
                {children}
            </button>
        </SimpleTooltip>
    );
}

function isApplePlatform(): boolean {
    return typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/.test(navigator.platform);
}
