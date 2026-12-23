import { useEffect, useMemo, useState } from "react";
import { ChevronRight } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import type { TimelineReplyEventData } from "@/core/types";
import { ConnectedUserName } from "@/features/profile";
import { cn } from "@/lib/utils";
import { formatTimelineTimestamp } from "../../model/timeline-format";
import { getTimelineMessageContentPreview } from "./message-actions";
import type { ThreadCardSummary } from "../chat/thread-room-projection";
import styles from "./timeline-connectors.module.css";

interface ThreadCardProps {
  clientId: string;
  root: TimelineReplyEventData | null;
  rootId: string;
  summary: ThreadCardSummary;
  onOpen?: (rootId: string, trigger: HTMLButtonElement) => void;
}

const minute = 60_000;
const day = 24 * 60 * minute;
const ageUnits = [
  [365 * day, "year"], [30 * day, "month"], [day, "day"], [60 * minute, "hour"],
] as const;

export function ThreadReplyAge({ timestamp }: { timestamp: number }) {
  const { i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? i18n.language;
  const formatter = useMemo(() => new Intl.RelativeTimeFormat(locale, { numeric: "auto", style: "narrow" }), [locale]);
  const [now, setNow] = useState(Date.now);
  const elapsed = Math.max(0, now - timestamp);
  const [step, unit] = ageUnits.find(([duration]) => elapsed >= duration) ?? [minute, "minute"];
  const value = Math.floor(elapsed / step);
  const absolute = formatTimelineTimestamp(timestamp);
  useEffect(() => {
    if (!absolute) return;
    const delay = Math.min(day, Math.max(1, timestamp + (value + 1) * step - Date.now()));
    const timer = setTimeout(() => setNow(Date.now()), delay);
    return () => clearTimeout(timer);
  }, [absolute, now, step, timestamp, value]);
  if (!absolute) return null;
  return <time className="shrink-0" dateTime={new Date(timestamp).toISOString()} title={absolute}>
    {formatter.format(-value, value ? unit : "second")}
  </time>;
}

export function ThreadCard({ clientId, root, rootId, summary, onOpen }: ThreadCardProps) {
  const { t } = useTranslation();
  const { latest, count, hasUnread, hasMention } = summary;
  const isUnread = Boolean(hasUnread);
  const isMention = isUnread && Boolean(hasMention);
  const author = latest && (latest.sender_name || latest.sender_id);
  return <div className={styles.cardRow}>
    <Button type="button" variant="outline" size="inline" data-thread-card={rootId}
      data-thread-unread={isUnread ? "true" : undefined}
      data-thread-mention={isMention ? "true" : undefined}
      className="flex h-auto w-fit min-w-0 max-w-[min(100%,24rem)] flex-col items-stretch gap-1 rounded-sm px-2 py-1.5 text-left text-sm shadow-none"
      disabled={!onOpen} onClick={(event) => onOpen?.(rootId, event.currentTarget)}>
      <span className="flex min-w-0 items-center gap-2">
        {isUnread && (
          <span
            aria-hidden="true"
            data-thread-card-unread-dot=""
            data-mention={isMention ? "true" : undefined}
            className={cn("size-1.5 shrink-0 rounded-full", isMention ? "bg-destructive" : "bg-primary")}
          />
        )}
        <span className="min-w-0 flex-1 truncate font-semibold">{root ? getTimelineMessageContentPreview(root.content) : t("timeline.thread.title", { defaultValue: "Thread" })}</span>
        <span className="flex shrink-0 items-center font-semibold text-blue-600 dark:text-blue-400">
          {count == null ? t("timeline.thread.open", { defaultValue: "View thread" })
            : t("timeline.thread.messageCount", { count, defaultValue: "{{count}} Message", defaultValue_other: "{{count}} Messages" })}
          <ChevronRight aria-hidden="true" className="size-3" />
        </span>
      </span>
      {isUnread && (
        <span className="sr-only">
          {isMention
            ? t("timeline.threads.unreadMentionStatus", { defaultValue: "Unread thread with mentions" })
            : t("timeline.threads.unreadStatus", { defaultValue: "Unread thread" })}
        </span>
      )}
      <span className="flex min-w-0 items-center gap-1.5 text-xs font-normal text-muted-foreground">
        {latest && author ? <>
          <Avatar userId={latest.sender_id} clientId={clientId} size="xs" alt="" src={latest.sender_avatar_url} fallback={author} />
          <span className="min-w-0 max-w-[40%] shrink-0 whitespace-nowrap font-medium text-foreground">
            <ConnectedUserName clientId={clientId} userId={latest.sender_id} text={author} surface="reply" />
          </span>
          <span className="min-w-0 truncate">{getTimelineMessageContentPreview(latest.content)}</span>
          <ThreadReplyAge timestamp={latest.timestamp} />
        </> : <span className="truncate">{t("timeline.thread.previewUnavailable", { defaultValue: "Latest reply unavailable" })}</span>}
      </span>
    </Button>
  </div>;
}
