import { useLayoutEffect, useRef, useState } from "react";
import { Settings } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { SidebarFooter, useSidebar } from "@/components/ui/sidebar";
import {
    Tooltip,
    TooltipContent,
    TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { CollapsedLeftPanelFooter, LeftPanelFooter } from "./left-panel-footer";

export interface RoomListFooterProps {
    onSettingsClick: () => void;
    onVoiceSettingsClick: () => void;
}

export function RoomListFooter({
    onSettingsClick,
    onVoiceSettingsClick,
}: RoomListFooterProps) {
    const { t } = useTranslation();
    const { state } = useSidebar();
    const collapsed = state === "collapsed";
    const [keepExpandedMounted, setKeepExpandedMounted] = useState(!collapsed);
    const expandedFooterRef = useRef<HTMLDivElement>(null);
    const collapsedFooterRef = useRef<HTMLDivElement>(null);

    useLayoutEffect(() => {
        if (!collapsed) {
            setKeepExpandedMounted(true);
            return;
        }
        if (expandedFooterRef.current) {
            const focused = document.activeElement;
            // Menu content is portaled outside the footer. Move focus to the collapsed
            // avatar trigger before unmounting so Radix dismisses the owned menu too.
            const focusedInMenu = Array.from(expandedFooterRef.current.querySelectorAll("[aria-controls]"))
                .some((trigger) => {
                    const id = trigger.getAttribute("aria-controls");
                    return id && document.getElementById(id)?.contains(focused);
                });
            if (expandedFooterRef.current.contains(focused) || focusedInMenu) {
                collapsedFooterRef.current
                    ?.querySelector<HTMLButtonElement>("[data-left-panel-avatar-trigger]")
                    ?.focus();
            }
        }
        setKeepExpandedMounted(false);
    }, [collapsed]);

    return (
        <SidebarFooter
            data-slot="room-list-footer"
            className={cn(
                "relative shrink-0 gap-0 overflow-hidden border-t border-border bg-background",
                collapsed ? "items-start px-0 pt-2 pb-3.25" : "p-0",
            )}
        >
            {collapsed && (
                <div
                    ref={collapsedFooterRef}
                    className="flex w-[var(--sidebar-width-icon)] flex-col items-center gap-2"
                >
                    <Tooltip>
                        <TooltipTrigger asChild>
                            <Button
                                type="button"
                                variant="sidebar"
                                size="icon"
                                onClick={onSettingsClick}
                                aria-label={t("settings.layout.title", { defaultValue: "Settings" })}
                                className="h-9 w-9 text-muted-foreground"
                            >
                                <Settings className="h-5 w-5" />
                            </Button>
                        </TooltipTrigger>
                        <TooltipContent side="right" align="center" sideOffset={10} motion="rail">
                            {t("settings.layout.title", { defaultValue: "Settings" })}
                        </TooltipContent>
                    </Tooltip>
                    <CollapsedLeftPanelFooter
                        interactive
                        menuMode="collapsed"
                        onSettingsClick={onSettingsClick}
                        onVoiceSettingsClick={onVoiceSettingsClick}
                        showCollapsedVoiceControls
                        statusBorderClassName="border-background"
                    />
                </div>
            )}

            {(!collapsed || keepExpandedMounted) && (
                <div
                    ref={expandedFooterRef}
                    aria-hidden={collapsed || undefined}
                    inert={collapsed || undefined}
                    className={cn(
                        collapsed && "pointer-events-none absolute inset-x-0 bottom-0 opacity-0",
                    )}
                >
                    <LeftPanelFooter
                        onSettingsClick={onSettingsClick}
                        onVoiceSettingsClick={onVoiceSettingsClick}
                    />
                </div>
            )}
        </SidebarFooter>
    );
}
