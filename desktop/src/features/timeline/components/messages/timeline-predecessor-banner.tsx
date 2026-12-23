import type { RefObject } from "react";
import { History } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { StatusPanel } from "@/components/ui/status-panel";
import { cn } from "@/lib/utils";

export interface TimelinePredecessor {
    onOpen: (() => void) | null;
}

export function TimelinePredecessorBanner({
    bannerRef,
    initialPresentationPending,
    predecessor,
    visible,
}: {
    bannerRef: RefObject<HTMLDivElement | null>;
    initialPresentationPending: boolean;
    predecessor: TimelinePredecessor;
    visible: boolean;
}) {
    const { t } = useTranslation();
    const interactive = !initialPresentationPending && visible;

    return (
        <div
            data-timeline-predecessor=""
            data-visible={interactive ? "true" : "false"}
            aria-hidden={!interactive || undefined}
            inert={!interactive || undefined}
            className={cn(
                "pointer-events-none absolute inset-x-0 top-0 z-10 overflow-hidden motion-reduce:transition-none",
                initialPresentationPending
                    ? "opacity-0 transition-none"
                    : "opacity-100 transition-opacity duration-100 ease-out",
            )}
        >
            <div
                ref={bannerRef}
                className={cn(
                    "border-b border-border/60 bg-background motion-reduce:transition-none",
                    initialPresentationPending
                        ? "transition-none"
                        : "transition-transform duration-200 ease-out",
                    visible ? "translate-y-0" : "-translate-y-full",
                    interactive ? "pointer-events-auto" : "pointer-events-none",
                )}
            >
                <StatusPanel
                    layout="banner"
                    variant="info"
                    action={
                        predecessor.onOpen ? (
                            <Button
                                type="button"
                                size="xs"
                                variant="outline"
                                className="text-foreground"
                                onClick={predecessor.onOpen}
                            >
                                <History aria-hidden="true" className="size-3.5" />
                                {t("timeline.upgrade.newRoom.viewPreviousRoom", {
                                    defaultValue: "View previous room",
                                })}
                            </Button>
                        ) : (
                            <span className="text-xs">
                                {t("timeline.upgrade.newRoom.historyUnavailable", {
                                    defaultValue: "Previous room is unavailable on this account.",
                                })}
                            </span>
                        )
                    }
                >
                    <span className="font-medium text-foreground">
                        {t("timeline.upgrade.newRoom.title", {
                            defaultValue: "This room continues an older room",
                        })}
                    </span>
                </StatusPanel>
            </div>
        </div>
    );
}
