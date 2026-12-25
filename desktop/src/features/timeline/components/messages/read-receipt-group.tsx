import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { useTranslation } from "react-i18next";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { SimpleTooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { useClientStore } from "@/stores/client-store";
import { useIgnoredUserIds } from "@/stores/ignored-users-store";
import { useReadReceiptPopoverStore } from "../../state/read-receipt-popover-store";
import {
  makeTimelineView,
  timelineViewKey,
  useTimelineReadReceiptsStore,
} from "../../state/timeline-read-receipts-store";
import { colorForSender } from "./event-tile-model";
import {
  formatRelativeReadTime,
  isEligibleReader,
  isolateBidi,
  readerDisplayName,
} from "./read-receipt-model";

const MAIN_TIMELINE_MAX_AVATARS = 4;
const THREAD_PANE_MAX_AVATARS = 2;

export interface ReadReceiptGroupProps {
  clientId: string;
  roomId: string;
  threadRootId?: string;
  remoteEventId: string | null;
  senderId: string;
  isDirectRoom?: boolean;
  showReadReceipts?: boolean;
  suppressed?: boolean;
}

function ReadReceiptGroupComponent({
  clientId,
  roomId,
  threadRootId,
  remoteEventId,
  senderId,
  isDirectRoom = false,
  showReadReceipts = true,
  suppressed = false,
}: ReadReceiptGroupProps) {
  const { t, i18n } = useTranslation();
  const selfUserId = useClientStore((state) => (
    state.activeClientId === clientId ? (state.myProfile?.user_id ?? null) : null
  ));
  const ignoredUserIds = useIgnoredUserIds(clientId);

  const view = useMemo(
    () => makeTimelineView(clientId, roomId, threadRootId),
    [clientId, roomId, threadRootId],
  );
  const viewKey = useMemo(() => timelineViewKey(view), [view]);

  const summary = useTimelineReadReceiptsStore((state) => {
    if (!remoteEventId) return undefined;
    return state.byView[viewKey]?.byEvent[remoteEventId];
  });

  const isPopoverOpen = useReadReceiptPopoverStore((state) => Boolean(
    remoteEventId
    && state.target
    && state.target.viewKey === viewKey
    && state.target.remoteEventId === remoteEventId,
  ));
  const togglePopover = useReadReceiptPopoverStore((state) => state.toggle);

  const [tooltipOpen, setTooltipOpen] = useState(false);

  useEffect(() => {
    if (isPopoverOpen) {
      setTooltipOpen(false);
    }
  }, [isPopoverOpen]);

  const locale = i18n.resolvedLanguage ?? i18n.language;
  const relativeFormatter = useMemo(
    () => new Intl.RelativeTimeFormat(locale, { numeric: "auto", style: "narrow" }),
    [locale],
  );

  const filteredInlineReaders = useMemo(() => {
    if (!summary) return [];
    return summary.readers.filter((entry) =>
      isEligibleReader(entry, selfUserId, senderId, ignoredUserIds),
    );
  }, [ignoredUserIds, selfUserId, senderId, summary]);

  const adjustedInlineTotalCount = useMemo(() => {
    if (!summary) return 0;
    const removedInlineCount = summary.readers.length - filteredInlineReaders.length;
    return Math.max(filteredInlineReaders.length, summary.totalCount - removedInlineCount);
  }, [filteredInlineReaders.length, summary]);

  const handleTooltipOpenChange = useCallback((nextOpen: boolean) => {
    setTooltipOpen(!isPopoverOpen && nextOpen);
  }, [isPopoverOpen]);

  const handleTriggerClick = useCallback((event: ReactMouseEvent<HTMLButtonElement>) => {
    if (!remoteEventId) return;
    setTooltipOpen(false);
    togglePopover({
      clientId,
      roomId,
      threadRootId,
      remoteEventId,
      senderId,
      triggerEl: event.currentTarget,
    });
  }, [clientId, remoteEventId, roomId, senderId, threadRootId, togglePopover]);

  if (
    !showReadReceipts
    || suppressed
    || !remoteEventId
    || !summary
    || filteredInlineReaders.length === 0
    || adjustedInlineTotalCount === 0
  ) {
    return null;
  }

  const now = Date.now();
  const firstReader = filteredInlineReaders[0]!;
  const secondReader = filteredInlineReaders[1];
  const firstName = readerDisplayName(firstReader);
  const secondName = secondReader ? readerDisplayName(secondReader) : null;
  const isolatedFirstName = isolateBidi(firstName);
  const isolatedSecondName = secondName ? isolateBidi(secondName) : null;

  let ariaLabel: string;
  let tooltipText: string;

  if (adjustedInlineTotalCount === 1) {
    ariaLabel = t("timeline.readReceipts.ariaLabelOne", {
      name: firstName,
      defaultValue: "Read by {{name}}",
    });
    const relativeTime = formatRelativeReadTime(firstReader.timestampMs, relativeFormatter, now);
    tooltipText = relativeTime
      ? t("timeline.readReceipts.tooltipOneWithTime", {
        name: isolatedFirstName,
        time: relativeTime,
        defaultValue: "Seen by {{name}} · {{time}}",
      })
      : t("timeline.readReceipts.tooltipOne", {
        name: isolatedFirstName,
        defaultValue: "Seen by {{name}}",
      });
  } else if (adjustedInlineTotalCount === 2 && secondName && isolatedSecondName) {
    ariaLabel = t("timeline.readReceipts.ariaLabelTwo", {
      first: firstName,
      second: secondName,
      defaultValue: "Read by {{first}} and {{second}}",
    });
    tooltipText = t("timeline.readReceipts.tooltipTwo", {
      first: isolatedFirstName,
      second: isolatedSecondName,
      defaultValue: "Seen by {{first}} and {{second}}",
    });
  } else if (secondName && isolatedSecondName) {
    const othersCount = Math.max(1, adjustedInlineTotalCount - 2);
    ariaLabel = t("timeline.readReceipts.ariaLabelMany", {
      first: firstName,
      second: secondName,
      count: othersCount,
      defaultValue: "Read by {{first}}, {{second}}, and {{count}} other",
      defaultValue_other: "Read by {{first}}, {{second}}, and {{count}} others",
    });
    tooltipText = t("timeline.readReceipts.tooltipMany", {
      first: isolatedFirstName,
      second: isolatedSecondName,
      count: othersCount,
      defaultValue: "Seen by {{first}}, {{second}}, and {{count}} other",
      defaultValue_other: "Seen by {{first}}, {{second}}, and {{count}} others",
    });
  } else {
    const othersCount = Math.max(1, adjustedInlineTotalCount - 1);
    ariaLabel = t("timeline.readReceipts.ariaLabelOneAndOthers", {
      first: firstName,
      count: othersCount,
      defaultValue: "Read by {{first}} and {{count}} other",
      defaultValue_other: "Read by {{first}} and {{count}} others",
    });
    tooltipText = t("timeline.readReceipts.tooltipOneAndOthers", {
      first: isolatedFirstName,
      count: othersCount,
      defaultValue: "Seen by {{first}} and {{count}} other",
      defaultValue_other: "Seen by {{first}} and {{count}} others",
    });
  }

  const isDirectSingleReader = Boolean(isDirectRoom)
    && !threadRootId
    && adjustedInlineTotalCount === 1
    && filteredInlineReaders.length === 1;
  const maxAvatars = threadRootId ? THREAD_PANE_MAX_AVATARS : MAIN_TIMELINE_MAX_AVATARS;
  const visibleAvatars = filteredInlineReaders.slice(0, maxAvatars);
  const overflowCount = Math.max(0, adjustedInlineTotalCount - visibleAvatars.length);

  return (
    <SimpleTooltip
      content={tooltipText}
      delayDuration={300}
      open={!isPopoverOpen && tooltipOpen}
      onOpenChange={handleTooltipOpenChange}
    >
      <Button
        type="button"
        variant="ghost"
        size="inline"
        aria-haspopup="dialog"
        aria-expanded={isPopoverOpen}
        aria-label={ariaLabel}
        data-read-receipt-trigger=""
        onClick={handleTriggerClick}
        className={cn(
          "pointer-events-auto inline-flex h-5 items-center rounded-full px-1",
          "transition-opacity duration-100 hover:bg-accent/60 motion-reduce:transition-none",
        )}
      >
        {isDirectSingleReader ? (
          <span className="inline-flex items-center gap-1" data-read-receipt-dm-seen="">
            <Avatar
              size="xs"
              animated={false}
              clientId={clientId}
              userId={firstReader.userId}
              src={firstReader.avatarUrl}
              alt=""
              fallback={firstName}
              fallbackColor={colorForSender(firstReader.userId)}
              className="size-4! ring-1 ring-background after:hidden"
              fallbackClassName="text-[9px] font-semibold"
            />
            <span className="text-[11px] leading-4 font-normal text-muted-foreground/80">
              {t("timeline.readReceipts.seen", { defaultValue: "Seen" })}
            </span>
          </span>
        ) : (
          <span className="inline-flex items-center -space-x-1.5" data-read-receipt-avatars="">
            {visibleAvatars.map((reader) => (
              <Avatar
                key={reader.userId}
                size="xs"
                animated={false}
                clientId={clientId}
                userId={reader.userId}
                src={reader.avatarUrl}
                alt=""
                fallback={readerDisplayName(reader)}
                fallbackColor={colorForSender(reader.userId)}
                className="size-4! ring-1 ring-background after:hidden"
                fallbackClassName="text-[9px] font-semibold"
              />
            ))}
            {overflowCount > 0 && (
              <span
                data-read-receipt-overflow=""
                className="relative inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-muted px-1 text-[10px] font-medium tabular-nums text-muted-foreground ring-1 ring-background"
              >
                +{overflowCount}
              </span>
            )}
          </span>
        )}
      </Button>
    </SimpleTooltip>
  );
}

export const ReadReceiptGroup = memo(ReadReceiptGroupComponent);
