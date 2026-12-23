import { Inbox, Search } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { NotificationBadge } from "@/components/ui/notification-badge";
import { SimpleTooltip } from "@/components/ui/tooltip";
import { useInboxMentionCount } from "@/features/inbox";
import { useNavigationStore } from "@/features/navigation";
import { cn } from "@/lib/utils";
import { useShellStore } from "../../state/shell-store";

export function GlobalNavigation() {
    const { t } = useTranslation();
    const mentionCount = useInboxMentionCount();
    const inboxActive = useNavigationStore(
        (state) => state.destination.kind === "inbox" || state.destination.kind === "messages",
    );
    const searchActive = useShellStore((state) => state.commandPaletteOpen);
    const findLabel = t("inbox.find", { defaultValue: "Find a conversation" });
    const inboxLabel = t("inbox.title", { defaultValue: "Inbox" });

    return (
        <>
            <SimpleTooltip content={findLabel}>
                <Button
                    variant="sidebar"
                    size="icon-sm"
                    className={searchActive ? "text-foreground" : "text-muted-foreground"}
                    aria-label={findLabel}
                    aria-haspopup="dialog"
                    aria-expanded={searchActive}
                    onClick={() => useShellStore.getState().toggleCommandPalette()}
                >
                    <Search className="size-4 shrink-0" />
                </Button>
            </SimpleTooltip>
            <SimpleTooltip content={inboxLabel}>
                <Button
                    variant={inboxActive ? "secondary" : "sidebar"}
                    className={cn(
                        "h-7 min-w-7 gap-1.5 px-1.5 transition-none",
                        inboxActive ? "text-foreground" : "text-muted-foreground",
                    )}
                    aria-label={inboxLabel}
                    aria-current={inboxActive ? "page" : undefined}
                    onClick={() => useNavigationStore.getState().showInbox()}
                >
                    <Inbox className="size-4 shrink-0" />
                    {mentionCount > 0 && (
                        <NotificationBadge
                            count={mentionCount}
                            aria-label={t("inbox.mentionCount", {
                                defaultValue: "{{count}} unread mentions",
                                defaultValue_one: "{{count}} unread mention",
                                count: mentionCount,
                            })}
                        />
                    )}
                </Button>
            </SimpleTooltip>
        </>
    );
}
