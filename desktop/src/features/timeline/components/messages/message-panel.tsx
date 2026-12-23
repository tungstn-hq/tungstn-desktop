import { memo, useEffect, useMemo, useRef, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { MessageErrorBoundary } from "@/components/message-error-boundary";
import type { TimelineEventData, TimelineItemData } from "@/core/types";
import type { TimelineMessageItemSharedProps } from "./message-item";
import { EventTile, timelineEventMatches } from "./event-tile";
import { buildMessagePanelRows, type SenderDisplayCache } from "./message-panel-rows";
import { TimelineDivider, useTimelineDateLabels } from "./timeline-divider";

export { buildMessageListBaseItems, buildMessagePanelRows } from "./message-panel-rows";

function TimelineStart({
    hasPredecessor,
    scrollToken,
}: {
    hasPredecessor: boolean;
    scrollToken: string;
}) {
    const { t } = useTranslation();

    return (
        <li
            data-scroll-tokens={scrollToken}
            className={hasPredecessor ? "pt-[var(--timeline-predecessor-banner-height,2.25rem)]" : undefined}
        >
            <div
                data-timeline-start=""
                className="mx_TimelineSeparator px-4 py-2 text-center text-xs text-muted-foreground"
            >
                {t("timeline.markers.beginning", { defaultValue: "Beginning of timeline" })}
            </div>
        </li>
    );
}

interface MessagePanelProps {
    eventById: Map<string, TimelineEventData>;
    hasPredecessor?: boolean;
    highlightedEventId: string | null;
    hitStart: boolean;
    ignoredUserIds?: ReadonlySet<string>;
    items: TimelineItemData[];
    pickerEventId: string | null;
    sharedProps: TimelineMessageItemSharedProps;
    showStateEvents: boolean;
}

function MessagePanelComponent({
    eventById,
    hasPredecessor = false,
    highlightedEventId,
    hitStart,
    ignoredUserIds,
    items,
    pickerEventId,
    sharedProps,
    showStateEvents,
}: MessagePanelProps) {
    const dateLabels = useTimelineDateLabels();
    const senderDisplayCacheRef = useRef<SenderDisplayCache>(new Map());
    const senderDisplayCacheScopeRef = useRef(`${sharedProps.clientId}:${sharedProps.roomId}`);

    useEffect(() => {
        const scope = `${sharedProps.clientId}:${sharedProps.roomId}`;
        if (senderDisplayCacheScopeRef.current === scope) return;
        senderDisplayCacheScopeRef.current = scope;
        senderDisplayCacheRef.current.clear();
    }, [sharedProps.clientId, sharedProps.roomId]);

    const rows = useMemo(() => buildMessagePanelRows({
        eventById,
        hitStart,
        ignoredUserIds,
        items,
        senderDisplayCache: senderDisplayCacheRef.current,
        showStateEvents,
        showSyntheticStart: hasPredecessor,
    }), [eventById, hasPredecessor, hitStart, ignoredUserIds, items, showStateEvents]);

    return rows.map((row): ReactNode => {
        if (row.kind === "date-separator") {
            return <TimelineDivider key={row.key} date={dateLabels(row.timestamp)} markerId={row.readMarkerId} scrollToken={row.scrollToken} />;
        }

        if (row.kind === "read-marker") {
            return <TimelineDivider key={row.key} markerId={row.key} />;
        }

        if (row.kind === "timeline-start") {
            return <TimelineStart key={row.key} hasPredecessor={hasPredecessor} scrollToken={row.scrollToken} />;
        }

        return (
            <MessageErrorBoundary key={row.key} content={row.event} listItem>
                <EventTile
                    event={row.event}
                    showSender={row.showSender}
                    repliedToEvent={row.repliedToEvent}
                    isHighlighted={timelineEventMatches(row.event, highlightedEventId)}
                    isPickerOpen={timelineEventMatches(row.event, pickerEventId)}
                    sharedProps={sharedProps}
                />
            </MessageErrorBoundary>
        );
    });
}

export const MessagePanel = memo(MessagePanelComponent);
