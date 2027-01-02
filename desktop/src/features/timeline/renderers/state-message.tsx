import { useCallback, useEffect, useState } from "react";
import { Server } from "lucide-react";
import type { TimelineEventData } from "@/core/types";
import { TimelineEventCopyJsonButton } from "../components/messages/message-actions";
import { formatTimelineTime, formatTimelineTimestamp } from "../model/timeline-format";

function formatStateType(stateType: string): string {
    // "m.room.member" → "Room Member", "m.room.topic" → "Room Topic", etc.
    const trimmed = stateType.replace(/^m\./, "").replace(/^room\./, "");
    return trimmed
        .split(".")
        .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
        .join(" ");
}

export function StateMessage({
    clientId,
    roomId,
    event,
    showSender,
    developerMode = false,
}: {
    clientId?: string;
    roomId?: string;
    event: TimelineEventData;
    showSender: boolean;
    developerMode?: boolean;
}) {
    const [toolbarMounted, setToolbarMounted] = useState(false);
    const mountToolbar = useCallback(() => setToolbarMounted(true), []);

    useEffect(() => {
        if (!developerMode) setToolbarMounted(false);
    }, [developerMode]);

    if (event.content.type !== "State") return null;

    const label = formatStateType(event.content.state_type);

    return (
        <div
            className={`group relative flex gap-3 px-4 py-1 text-muted-foreground hover:bg-accent/30 ${showSender ? "mt-2" : ""}`}
            onMouseEnter={mountToolbar}
            onFocusCapture={mountToolbar}
        >
            {developerMode && toolbarMounted && (
                <div
                    className="pointer-events-none absolute right-2 top-0 z-20 flex -translate-y-1/2 items-center gap-px rounded-lg border border-border bg-card px-1 py-0.5 opacity-0 shadow-md transition-none group-hover:pointer-events-auto group-hover:opacity-100"
                >
                    <TimelineEventCopyJsonButton
                        clientId={clientId}
                        roomId={roomId}
                        event={event}
                    />
                </div>
            )}

            <div className="flex w-9 shrink-0 items-baseline justify-end py-1">
                {showSender ? (
                    <div className="flex h-9 w-9 items-center justify-center rounded-full bg-muted/70">
                        <Server className="h-4 w-4 text-muted-foreground" />
                    </div>
                ) : (
                    <span
                        aria-hidden="true"
                        className="pointer-events-none origin-right scale-75 shrink-0 whitespace-nowrap pt-0.5 text-xs tabular-nums opacity-0 transition-opacity group-hover:opacity-100"
                    >
                        {formatTimelineTime(event.timestamp)}
                    </span>
                )}
            </div>
            <div className="min-w-0 flex-1">
                {showSender && (
                    <div className="flex items-baseline gap-2 pb-0.5">
                        <span className="text-sm font-semibold">{label}</span>
                        <span className="text-xs">{formatTimelineTimestamp(event.timestamp)}</span>
                    </div>
                )}
                <p className="text-sm">{event.content.description}</p>
            </div>
        </div>
    );
}
