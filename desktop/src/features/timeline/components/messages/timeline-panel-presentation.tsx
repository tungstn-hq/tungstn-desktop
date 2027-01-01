import { useEffect, useState } from "react";
import { reactionPickerId } from "./use-timeline-reaction-picker";
import { createPortal } from "react-dom";
import { ArrowDown, ArrowUp, CheckCheck, Loader2, Spool, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { floatingEmojiPickerPosition } from "@/shared/emoji-picker";
import { isMxcUrl } from "@/shared/media-thumbnail-cache-url";
import type { ReactionExtraMetadata } from "@/core/types";
import type { EffectiveEmoticonEntry } from "../emoticons/room-emoticon-utils";
import { ChatEmojiPicker } from "../composer/chat-emoji-picker";
import { sanitizeReactionShortcode } from "./reaction-key";

export function useDelayedTrue(value: boolean, delayMs: number): boolean {
    const [visible, setVisible] = useState(false);

    useEffect(() => {
        if (!value) {
            setVisible(false);
            return undefined;
        }

        const timeout = window.setTimeout(() => setVisible(true), delayMs);
        return () => window.clearTimeout(timeout);
    }, [delayMs, value]);

    return value && visible;
}

const TIMELINE_LOADING_LABEL_DELAY_MS = 400;

export function TimelineLoadingOverlay({ visible }: { visible: boolean }) {
    const { t } = useTranslation();
    const showLabel = useDelayedTrue(visible, TIMELINE_LOADING_LABEL_DELAY_MS);

    return (
        <div
            aria-hidden={!visible}
            className={cn(
                "pointer-events-none absolute inset-0 z-10 flex items-center justify-center transition-opacity duration-150 ease-out motion-reduce:transition-none",
                visible ? "opacity-100" : "opacity-0",
            )}
            data-timeline-loading-overlay
        >
            <div
                aria-atomic="true"
                aria-live="polite"
                className="inline-flex flex-col items-center gap-2 text-muted-foreground"
                role="status"
            >
                <Loader2
                    aria-hidden="true"
                    className="size-5 shrink-0 animate-spin motion-reduce:animate-none"
                />
                <span
                    className={showLabel ? "text-xs text-muted-foreground" : "sr-only"}
                    data-timeline-loading-label-visible={showLabel ? "true" : "false"}
                >
                    {t("timeline.loading", { defaultValue: "Loading messages…" })}
                </span>
            </div>
        </div>
    );
}

export function TimelineSpinner({ position }: { position: "top" | "bottom" }) {
    const { t } = useTranslation();

    return (
        <li
            aria-live="polite"
            className="flex justify-center px-4 py-3 text-xs text-muted-foreground"
            data-scroll-tokens={`pagination:${position}`}
        >
            {t("timeline.loading", { defaultValue: "Loading messages…" })}
        </li>
    );
}

export function TimelineLoadOlderNotice({
    variant,
    onLoadOlder,
}: {
    variant: "top" | "empty";
    onLoadOlder: () => void;
}) {
    const { t } = useTranslation();

    if (variant === "empty") {
        return (
            <div
                data-timeline-load-older="empty"
                className="pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 px-6 text-center"
            >
                <p className="text-sm text-muted-foreground">
                    {t("timeline.noRecentMessages", {
                        defaultValue: "No recent messages",
                    })}
                </p>
                <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={onLoadOlder}
                    className="pointer-events-auto"
                >
                    {t("timeline.loadOlder", {
                        defaultValue: "Load older messages",
                    })}
                </Button>
            </div>
        );
    }

    return (
        <li
            data-timeline-load-older="top"
            className="flex justify-center px-4 py-2"
        >
            <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={onLoadOlder}
                className="text-xs text-muted-foreground hover:text-foreground"
            >
                {t("timeline.loadOlder", {
                    defaultValue: "Load older messages",
                })}
            </Button>
        </li>
    );
}

export function UnreadMarkerNotice({
    offsetForPredecessorBanner = false,
    onJump,
    onMarkAsRead,
}: {
    offsetForPredecessorBanner?: boolean;
    onJump: () => void;
    onMarkAsRead: () => void;
}) {
    const { t } = useTranslation();

    return (
        <div
            data-unread-marker-notice=""
            data-offset-predecessor={offsetForPredecessorBanner ? "true" : undefined}
        >
            <div className="pointer-events-auto inline-flex h-8 items-center overflow-hidden rounded-full border border-border/60 bg-background/85 text-xs shadow-lg backdrop-blur">
                <Button
                    type="button"
                    variant="ghost"
                    size="inline"
                    data-unread-marker-jump=""
                    onClick={onJump}
                    className="h-full gap-1.5 rounded-none rounded-l-full pl-3 pr-2.5 text-xs font-medium text-foreground hover:bg-accent/60 focus-visible:ring-inset"
                >
                    <span
                        aria-hidden="true"
                        className="size-1.5 shrink-0 rounded-full bg-destructive"
                    />
                    <ArrowUp className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                    <span>
                        {t("timeline.unreadBanner.jumpToUnread", {
                            defaultValue: "Jump to unread",
                        })}
                    </span>
                </Button>
                <Button
                    type="button"
                    variant="ghost"
                    size="inline"
                    data-unread-marker-mark-read=""
                    onClick={onMarkAsRead}
                    className="h-full gap-1.5 rounded-none rounded-r-full border-l border-border/50 pl-2.5 pr-3 text-xs font-medium text-muted-foreground hover:bg-accent/60 hover:text-foreground focus-visible:ring-inset"
                >
                    <CheckCheck className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span>
                        {t("timeline.unreadBanner.markAsRead", {
                            defaultValue: "Mark as read",
                        })}
                    </span>
                </Button>
            </div>
        </div>
    );
}

export function UnreadThreadsNotice({
    count,
    hasMention = false,
    offsetForPredecessorBanner = false,
    stacked = false,
    onOpen,
    onDismiss,
}: {
    count: number;
    hasMention?: boolean;
    offsetForPredecessorBanner?: boolean;
    stacked?: boolean;
    onOpen: (trigger: HTMLButtonElement) => void;
    onDismiss: () => void;
}) {
    const { t } = useTranslation();

    const topOffsetClass = offsetForPredecessorBanner
        ? "top-[calc(var(--timeline-predecessor-banner-height,2.25rem)+0.75rem)]"
        : "top-3";
    const wrapperClassName = stacked
        ? undefined
        : cn("pointer-events-none absolute inset-x-0 z-10 flex justify-center", topOffsetClass);

    return (
        <div
            className={wrapperClassName}
            data-unread-threads-notice=""
            data-offset-predecessor={offsetForPredecessorBanner ? "true" : undefined}
        >
            <div className="pointer-events-auto inline-flex h-8 items-center overflow-hidden rounded-full border border-border/60 bg-background/85 text-xs shadow-lg backdrop-blur">
                <Button
                    type="button"
                    variant="ghost"
                    size="inline"
                    data-unread-threads-open=""
                    onClick={(event) => onOpen(event.currentTarget)}
                    className="h-full gap-1.5 rounded-none rounded-l-full pl-3 pr-2 text-xs font-medium text-foreground hover:bg-accent/60 focus-visible:ring-inset"
                >
                    <span
                        aria-hidden="true"
                        data-unread-threads-dot=""
                        data-mention={hasMention ? "true" : undefined}
                        className={cn(
                            "size-1.5 shrink-0 rounded-full",
                            hasMention ? "bg-destructive" : "bg-primary",
                        )}
                    />
                    <Spool className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                    <span>
                        {t("timeline.threads.unreadPill", {
                            count,
                            defaultValue: "{{count}} unread thread",
                            defaultValue_other: "{{count}} unread threads",
                        })}
                    </span>
                </Button>
                <Button
                    type="button"
                    variant="ghost"
                    size="inline"
                    data-unread-threads-dismiss=""
                    onClick={onDismiss}
                    aria-label={t("timeline.threads.dismissUnreadPill", {
                        defaultValue: "Dismiss unread threads notice",
                    })}
                    className="h-full rounded-none rounded-r-full border-l border-border/50 px-2 text-muted-foreground hover:bg-accent/60 hover:text-foreground focus-visible:ring-inset"
                >
                    <X className="h-3 w-3" aria-hidden="true" />
                </Button>
            </div>
        </div>
    );
}

export function JumpToPresentNotice({ onClick }: { onClick: () => void }) {
    const { t } = useTranslation();

    return (
        <div className="pointer-events-none absolute inset-x-0 bottom-3 z-10 flex justify-center">
            <Button
                type="button"
                variant="secondary"
                onClick={onClick}
                className="pointer-events-auto h-8 gap-2 rounded-full border border-border/60 bg-background/85 px-3 text-xs shadow-lg backdrop-blur"
            >
                {t("timeline.jumpToPresent.action", { defaultValue: "Jump to present" })}
                <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
        </div>
    );
}

export function ReactionPickerOverlay({
    clientId,
    emojiEntries,
    onSelect,
    pickerState,
}: {
    clientId?: string;
    emojiEntries: EffectiveEmoticonEntry[];
    onSelect: (eventId: string, key: string, metadata?: ReactionExtraMetadata) => void;
    pickerState: { eventId: string; anchorRect: DOMRect } | null;
}) {
    if (!pickerState) return null;

    return createPortal(
        <div
            id={reactionPickerId(pickerState.eventId)}
            data-emoji-picker-root
            className="fixed z-40"
            style={floatingEmojiPickerPosition(pickerState.anchorRect)}
        >
            <ChatEmojiPicker clientId={clientId}
                entries={emojiEntries}
                onSelect={(value, selection) => {
                    if (selection?.kind === "custom" && selection.mxcUrl && isMxcUrl(selection.mxcUrl)) {
                        const shortcode = sanitizeReactionShortcode(selection.shortcode);
                        if (shortcode) {
                            onSelect(pickerState.eventId, selection.mxcUrl, { shortcode });
                        } else {
                            onSelect(pickerState.eventId, selection.mxcUrl);
                        }
                        return;
                    }
                    onSelect(pickerState.eventId, value);
                }}
            />
        </div>,
        document.body,
    );
}
