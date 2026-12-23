import { AlertTriangle, Globe2, MessageSquare } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import type { SearchWarning } from "@/core/types";
import { cn } from "@/lib/utils";
import type { MessageSearchMode } from "./message-search-model";

function SearchModeButton({
    active,
    children,
    onClick,
}: {
    active: boolean;
    children: React.ReactNode;
    onClick: () => void;
}) {
    return (
        <Button
            type="button"
            variant={active ? "secondary" : "ghost"}
            size="sm"
            aria-pressed={active}
            onClick={onClick}
            className={cn(
                "h-7 px-2.5",
                active
                    ? "ring-1 ring-border"
                    : "text-muted-foreground",
            )}
        >
            {children}
        </Button>
    );
}

function SearchWarningMessage({ warning }: { warning: SearchWarning }) {
    const { t } = useTranslation();

    if (warning.source === "server") {
        return (
            <>
                {t("timeline.search.warnings.server", {
                    defaultValue: "Some homeserver results are unavailable.",
                })}
            </>
        );
    }
    if (warning.code === "local_query_unsupported") {
        return (
            <>
                {t("timeline.search.warnings.localQuery", {
                    defaultValue: "Some encrypted results could not be searched for this query.",
                })}
            </>
        );
    }
    return (
        <>
            {t("timeline.search.warnings.local", {
                defaultValue: "Some encrypted results are unavailable.",
            })}
        </>
    );
}

export function MessageSearchSheetHeader({
    indexingActive,
    mode,
    onModeChange,
    trimmedQuery,
    warnings,
}: {
    indexingActive: boolean;
    mode: MessageSearchMode;
    onModeChange: (mode: MessageSearchMode) => void;
    trimmedQuery: string;
    warnings: SearchWarning[];
}) {
    const { t } = useTranslation();

    return (
        <>
            <div className="flex min-h-12 items-center gap-2 border-b border-border px-3">
                <div className="min-w-0 flex-1">
                    <h2 className="truncate text-sm font-semibold text-foreground">
                        {t("timeline.search.title", { defaultValue: "Search" })}
                    </h2>
                    {trimmedQuery && (
                        <p className="truncate text-xs text-muted-foreground">
                            {trimmedQuery}
                        </p>
                    )}
                </div>
            </div>
            <div className="border-b border-border p-2">
                <div className="inline-flex rounded-lg bg-muted p-0.5">
                    <SearchModeButton active={mode === "room"} onClick={() => onModeChange("room")}>
                        <span className="inline-flex items-center gap-1.5">
                            <MessageSquare className="h-3.5 w-3.5" aria-hidden="true" />
                            {t("timeline.search.scope.room", { defaultValue: "Room" })}
                        </span>
                    </SearchModeButton>
                    <SearchModeButton active={mode === "all"} onClick={() => onModeChange("all")}>
                        <span className="inline-flex items-center gap-1.5">
                            <Globe2 className="h-3.5 w-3.5" aria-hidden="true" />
                            {t("timeline.search.scope.all", { defaultValue: "All" })}
                        </span>
                    </SearchModeButton>
                </div>
                {indexingActive && (
                    <p className="mt-2 text-xs text-muted-foreground">
                        {t("timeline.search.indexing", { defaultValue: "Encrypted history is still indexing." })}
                    </p>
                )}
                {warnings.length > 0 && (
                    <div className="mt-2 space-y-1">
                        {warnings.map((warning) => (
                            <p
                                key={`${warning.source}:${warning.code}`}
                                className="flex items-center gap-1.5 text-xs text-muted-foreground"
                            >
                                <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
                                <span>
                                    <SearchWarningMessage warning={warning} />
                                </span>
                            </p>
                        ))}
                    </div>
                )}
            </div>
        </>
    );
}
