import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

export const TIMELINE_ITEM_ROW_CLASS = "relative px-4 py-1";

interface TimelineItemLayoutProps {
  as?: "div" | "span";
  avatar: ReactNode;
  avatarClassName?: string;
  header?: ReactNode;
  reply?: ReactNode;
  actions?: ReactNode;
  notice?: ReactNode;
  footer?: ReactNode;
  receiptGutterClassName?: string;
  children: ReactNode;
}

/** Shared presentation for timeline events and compact conversation previews.
 * The caller owns the row, navigation and event-specific interactions.
 */
export function TimelineItemLayout({
  as: Slot = "div", avatar, avatarClassName, header, reply, actions, notice, footer, receiptGutterClassName, children,
}: TimelineItemLayoutProps) {
  return <>
    {reply && <Slot className="mx_EventTile_replyLine ml-12 block min-w-0" data-timeline-reply-preview>
      {reply}
    </Slot>}
    {header && <Slot className="mx_EventTile_senderDetails ml-12 flex min-w-0 items-baseline gap-2 pb-0.5">
      {header}
    </Slot>}
    <Slot className={cn(
      "mx_EventTile_avatar absolute left-4 flex w-9 justify-end",
      header ? "h-[calc(1lh+var(--spacing)*5.5)] items-center text-sm leading-relaxed" : "h-9 items-start",
      reply ? "top-8" : "top-1",
      avatarClassName,
    )}>
      {avatar}
    </Slot>
    <Slot className="mx_EventTile_line ml-12 block min-w-0" data-timeline-event-line>
      {actions}
      <Slot className={cn("mx_EventTile_body block min-w-0", receiptGutterClassName)}>{children}</Slot>
      {notice}
    </Slot>
    {footer && <Slot className={cn("mx_EventTile_footer ml-12 block min-w-0", receiptGutterClassName ?? "pr-4")} data-timeline-event-footer>
      {footer}
    </Slot>}
  </>;
}
