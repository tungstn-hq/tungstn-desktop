import { ChevronLeft, ChevronRight, Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { RoomSummary, SearchResult, TimelineEventData } from "@/core/types";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import type { RenderedEmoticon } from "../emoticons/emoticon-rendering";
import {
    searchResultEventKey,
    searchResultPresentationEvent,
    type MessageSearchBodyState,
    type MessageSearchMode,
} from "./message-search-model";
import { SearchResultRow } from "./message-search-result-row";
import { MessageErrorBoundary } from "@/components/message-error-boundary";
import { SimpleTooltip } from "@/components/ui/tooltip";

interface MessageSearchResultContext {
    clientId: string;
    currentRoomId: string;
    hydratedEvents: ReadonlyMap<string, TimelineEventData>;
    mode: MessageSearchMode;
    roomEmoticonMap: ReadonlyMap<string, RenderedEmoticon>;
    roomsById: ReadonlyMap<string, RoomSummary>;
}

interface MessageSearchPagination {
    end: number;
    hasNextPage: boolean;
    hasPreviousPage: boolean;
    loadingMore: boolean;
    page: number;
    start: number;
    visible: boolean;
    onNextPage: () => void;
    onPreviousPage: () => void;
}

const EMPTY_EMOTICON_MAP = new Map<string, RenderedEmoticon>();

export function MessageSearchBody({
    bodyState,
    error,
    onOpenResult,
    pagination,
    resultContext,
    results,
}: {
    bodyState: MessageSearchBodyState;
    error: string | null;
    onOpenResult: (result: SearchResult, trigger?: HTMLElement) => void;
    pagination: MessageSearchPagination;
    resultContext: MessageSearchResultContext;
    results: SearchResult[];
}) {
    const { t } = useTranslation();

    switch (bodyState) {
        case "empty-query":
            return (
                <div className="flex h-full items-center justify-center px-4 text-xs text-muted-foreground">
                    {t("timeline.search.emptyQuery", { defaultValue: "Type at least 2 characters." })}
                </div>
            );
        case "loading":
            return (
                <div className="flex h-full items-center justify-center gap-2 text-xs text-muted-foreground">
                    <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                    {t("timeline.search.loading", { defaultValue: "Searching" })}
                </div>
            );
        case "error":
            return (
                <div className="flex h-full items-center justify-center px-4 text-center text-xs text-destructive">
                    {error}
                </div>
            );
        case "results":
            return (
                <div className="flex h-full min-h-0 flex-col">
                    <ScrollArea data-search-scroll="" key={pagination.page} className="min-h-0 flex-1 p-2">
                        <div className="space-y-2 pb-2">
                            {results.map((result) => {
                                const resultRoom = resultContext.roomsById.get(result.roomId);
                                const resultEmoticonMap = result.roomId === resultContext.currentRoomId
                                    ? resultContext.roomEmoticonMap
                                    : EMPTY_EMOTICON_MAP;
                                const hydrated = resultContext.hydratedEvents.get(searchResultEventKey(result.roomId, result.eventId));
                                return (
                                  <MessageErrorBoundary key={searchResultEventKey(result.roomId, result.eventId)} content={hydrated ?? result}>
                                    <SearchResultRow
                                        result={result}
                                        context={{
                                            clientId: resultContext.clientId,
                                            roomEmoticonMap: resultEmoticonMap,
                                        }}
                                        presentation={{
                                            event: searchResultPresentationEvent(result, hydrated),
                                            roomName: resultRoom?.display_name ?? result.roomId,
                                            showRoom: resultContext.mode === "all",
                                        }}
                                        onOpen={(trigger) => onOpenResult(result, trigger)}
                                    />
                                  </MessageErrorBoundary>
                                );
                            })}
                        </div>
                    </ScrollArea>
                    {pagination.visible && (
                        <div className="flex min-h-11 items-center justify-between gap-2 border-t border-border px-3">
                            <span className="text-xs tabular-nums text-muted-foreground">
                                {t("timeline.search.pagination.range", {
                                    defaultValue: "{{start}}-{{end}}",
                                    start: pagination.start,
                                    end: pagination.end,
                                })}
                            </span>
                            <div className="flex items-center gap-px overflow-hidden rounded-full">
                                <SimpleTooltip content={t("timeline.search.pagination.previous", { defaultValue: "Previous page" })}>
                                    <Button
                                        type="button"
                                        variant="ghost"
                                        size="icon-md"
                                        className="rounded-l-full rounded-r-none focus-visible:ring-inset"
                                        disabled={!pagination.hasPreviousPage || pagination.loadingMore}
                                        onClick={pagination.onPreviousPage}
                                        aria-label={t("timeline.search.pagination.previous", { defaultValue: "Previous page" })}
                                    >
                                        <ChevronLeft className="h-4 w-4" aria-hidden="true" />
                                    </Button>
                                </SimpleTooltip>
                                <SimpleTooltip content={t("timeline.search.pagination.next", { defaultValue: "Next page" })}>
                                    <Button
                                        type="button"
                                        variant="ghost"
                                        size="icon-md"
                                        className="rounded-l-none rounded-r-full focus-visible:ring-inset"
                                        disabled={!pagination.hasNextPage || pagination.loadingMore}
                                        onClick={pagination.onNextPage}
                                        aria-label={t("timeline.search.pagination.next", { defaultValue: "Next page" })}
                                    >
                                        {pagination.loadingMore ? (
                                            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                                        ) : (
                                            <ChevronRight className="h-4 w-4" aria-hidden="true" />
                                        )}
                                    </Button>
                                </SimpleTooltip>
                            </div>
                        </div>
                    )}
                </div>
            );
        case "no-results":
            return (
                <div className="flex h-full items-center justify-center px-4 text-xs text-muted-foreground">
                    {t("timeline.search.noResults", { defaultValue: "No results" })}
                </div>
            );
    }
}
