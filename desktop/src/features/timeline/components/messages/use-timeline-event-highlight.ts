import { useCallback, useEffect, useState } from "react";

const REPLY_HIGHLIGHT_MS = 1400;

interface TimelineEventHighlightOptions {
    focusedEventId: string | null;
    viewKey: string;
}

export function useTimelineEventHighlight({
    focusedEventId,
    viewKey,
}: TimelineEventHighlightOptions) {
    const [highlightedEventId, setHighlightedEventId] = useState<string | null>(focusedEventId);

    useEffect(() => {
        setHighlightedEventId(focusedEventId);
    }, [focusedEventId, viewKey]);

    useEffect(() => {
        if (!highlightedEventId) return undefined;
        const timeout = window.setTimeout(() => setHighlightedEventId(null), REPLY_HIGHLIGHT_MS);
        return () => window.clearTimeout(timeout);
    }, [highlightedEventId]);

    const highlightEvent = useCallback((eventId: string) => {
        setHighlightedEventId(eventId);
    }, []);

    return {
        highlightedEventId,
        highlightEvent,
    };
}
