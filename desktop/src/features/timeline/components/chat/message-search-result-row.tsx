import type { MouseEvent as ReactMouseEvent } from "react";
import { useTranslation } from "react-i18next";
import type { SearchResult, TimelineEventData } from "@/core/types";
import { formatTimelineTimestamp } from "../../model/timeline-format";
import type { RenderedEmoticon } from "../emoticons/emoticon-rendering";
import { UserMenuRoomContext } from "@/components/user-context-menu";
import { MessageItem } from "../messages/message-item";

interface SearchResultMessageContext {
    clientId: string;
    roomEmoticonMap: ReadonlyMap<string, RenderedEmoticon>;
}

interface SearchResultPresentation {
    event: TimelineEventData;
    roomName: string;
    showRoom: boolean;
}

export function SearchResultRow({
    context,
    onOpen,
    presentation,
    result,
}: {
    context: SearchResultMessageContext;
    onOpen: (trigger: HTMLElement) => void;
    presentation: SearchResultPresentation;
    result: SearchResult;
}) {
    const { t } = useTranslation();
    const timestamp = formatTimelineTimestamp(result.timestamp);
    const displayName = result.senderDisplayName ?? result.senderId;
    const handleClick = (event: ReactMouseEvent<HTMLDivElement>) => {
        const target = event.target as HTMLElement | null;
        if (target?.closest("a,button,input,textarea,select,[data-emoji-picker-root]")) return;
        onOpen(event.currentTarget);
    };

    return (
        <div
            role="button"
            data-search-event-id={result.eventId}
            tabIndex={0}
            aria-label={`Open search result from ${displayName}${timestamp ? ` at ${timestamp}` : ""}`}
            onClick={handleClick}
            onKeyDown={(event) => {
                if (event.target !== event.currentTarget || event.defaultPrevented || event.repeat) return;
                if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    onOpen(event.currentTarget);
                }
            }}
            className="group relative cursor-pointer rounded-md border border-border/70 bg-card/60 py-2.5 outline-none transition-none hover:border-border hover:bg-accent/20 focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring"
        >
            <span
                aria-hidden="true"
                className="pointer-events-none absolute right-2 top-2 rounded-md border border-border bg-background/95 px-1.5 py-0.5 text-xs font-medium text-muted-foreground opacity-0 shadow-sm transition-none group-hover:opacity-100 group-focus-visible:opacity-100"
            >
                {t("timeline.search.actions.jump", { defaultValue: "Jump" })}
            </span>
            {presentation.showRoom && (
                <div className="px-3 pb-0.5 pr-16">
                    <span className="block min-w-0 truncate text-xs font-medium text-muted-foreground">
                        {presentation.roomName}
                    </span>
                </div>
            )}
            <UserMenuRoomContext.Provider value={result.roomId}>
                <MessageItem
                    clientId={context.clientId}
                    roomId={result.roomId}
                    roomEmoticonMap={context.roomEmoticonMap}
                    autoplayGifs={false}
                    collapseImagesByDefault={false}
                    previewMedia={false}
                    previewUrls={false}
                    autoLoadRemoteGifLinks={false}
                    showStateEvents={false}
                    event={presentation.event}
                    showSender
                    repliedToEvent={null}
                    hoverable={false}
                    className="mt-0 py-0 pl-3 pr-14"
                />
            </UserMenuRoomContext.Provider>
        </div>
    );
}
