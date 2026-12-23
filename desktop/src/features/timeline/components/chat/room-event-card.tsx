import type { ComponentProps, ReactNode } from "react";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Item, ItemContent, ItemDescription, ItemTitle } from "@/components/ui/item";
import type { RoomThreadSender } from "@/core/types";
import { ConnectedUserName, USERNAME_BLEED_CLASS } from "@/features/profile";
import { cn } from "@/lib/utils";
import { colorForSender } from "../messages/event-tile-model";

interface RoomEventCardProps extends Omit<ComponentProps<"button">, "title"> {
  clientId: string;
  title: ReactNode;
  titlePrefix?: ReactNode;
  unread?: boolean;
  sender?: RoomThreadSender;
  excerpt?: ReactNode;
  time?: ReactNode;
}

export function RoomEventCard({
  clientId,
  title,
  titlePrefix,
  unread = false,
  sender,
  excerpt,
  time,
  children,
  ...button
}: RoomEventCardProps) {
  const name = sender ? sender.name || sender.userId : "";
  const titleToneClassName = unread ? "font-bold text-foreground" : "font-semibold";
  return <Item asChild clickable={!button["aria-disabled"]} size="sm" variant="outline" className="gap-2 rounded-[0.375rem] bg-card px-3 py-2">
    <Button type="button" variant="ghost" size="inline" className="w-full justify-start text-left" {...button}>
      <ItemContent>
        {titlePrefix ? (
          <ItemTitle className={cn("flex min-w-0 items-center gap-1.5 leading-snug", titleToneClassName)}>
            {titlePrefix}
            <span className="min-w-0 truncate">{title}</span>
          </ItemTitle>
        ) : (
          <ItemTitle className={cn("block truncate leading-snug", titleToneClassName)}>{title}</ItemTitle>
        )}
        {(sender || excerpt || time) && <ItemDescription className="flex items-center gap-1 text-xs leading-snug">
          {sender && <>
            <Avatar userId={sender.userId} clientId={clientId} size="xs" className="data-[size=xs]:size-4" src={sender.avatarUrl} alt="" fallback={name} />
            <span className={`box-content max-w-[42%] shrink-0 truncate font-semibold ${USERNAME_BLEED_CLASS}`} style={{ color: colorForSender(sender.userId) }}>
              <ConnectedUserName clientId={clientId} userId={sender.userId} text={name} surface="reply" />{excerpt && ":"}
            </span>
          </>}
          {excerpt && <span className={cn("min-w-0 truncate", unread && "font-medium text-foreground")}>{excerpt}</span>}
          {time && <><span aria-hidden="true">·</span>{time}</>}
        </ItemDescription>}
      </ItemContent>
      {children}
    </Button>
  </Item>;
}
