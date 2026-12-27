import { ArrowRight, Loader2, ShieldQuestion, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { RoomType, type RoomAccessPreview, type RoomSummary } from "@/core/types";
import { cn } from "@/lib/utils";

export type RoomReplacementActionKind = "open" | "join" | "knock" | "cancel_knock";

export interface RoomReplacementAction {
  kind: RoomReplacementActionKind;
  pending?: boolean;
  onAction: () => void;
}

export function resolveRoomReplacementActionKind(
  successorRoom: Pick<RoomSummary, "membership"> | null,
  preview: RoomAccessPreview | null,
): RoomReplacementActionKind | null {
  if (successorRoom?.membership === "Joined" || successorRoom?.membership === "Invited") {
    return "open";
  }
  if (successorRoom?.membership === "Knocked") {
    return "cancel_knock";
  }
  if (successorRoom?.membership === "Banned") {
    return null;
  }
  if (!preview) {
    return null;
  }
  if (preview.membership === "Joined" || preview.membership === "Invited") {
    return "open";
  }
  if (preview.membership === "Knocked") {
    return "cancel_knock";
  }
  if (preview.membership === "Banned") {
    return null;
  }
  if (preview.join_rule === "Public") {
    return "join";
  }
  if (preview.join_rule === "Restricted") {
    return preview.can_join_restricted ? "join" : null;
  }
  if (preview.join_rule === "KnockRestricted") {
    return preview.can_join_restricted ? "join" : "knock";
  }
  if (preview.join_rule === "Knock") {
    return "knock";
  }
  return null;
}

export function reconcilePreviewAfterKnock(
  previous: RoomAccessPreview | null,
  refreshed: RoomAccessPreview | null,
  clientId: string,
  roomId: string,
): RoomAccessPreview {
  if (refreshed && (refreshed.membership === "Joined" || refreshed.membership === "Invited")) {
    return refreshed;
  }
  if (refreshed) {
    const preservePreviousRule =
      refreshed.join_rule === "Unknown" && previous && previous.join_rule !== "Unknown";
    return {
      ...refreshed,
      membership: "Knocked",
      ...(preservePreviousRule
        ? {
            join_rule: previous.join_rule,
            join_rule_raw: previous.join_rule_raw,
            allowed_room_ids: previous.allowed_room_ids,
            can_join_restricted: previous.can_join_restricted,
          }
        : {}),
    };
  }
  if (previous) {
    return { ...previous, membership: "Knocked" };
  }
  return {
    client_id: clientId,
    room_id: roomId,
    address: roomId,
    display_name: null,
    avatar_url: null,
    topic: null,
    room_type: RoomType.Default,
    is_direct: false,
    member_count: 0,
    membership: "Knocked",
    join_rule: "Knock",
    join_rule_raw: "knock",
    allowed_room_ids: [],
    can_join_restricted: false,
  };
}

export function reconcilePreviewAfterCancelKnock(
  previous: RoomAccessPreview | null,
  refreshed: RoomAccessPreview | null,
): RoomAccessPreview | null {
  if (refreshed) {
    if (
      refreshed.membership === "Joined"
      || refreshed.membership === "Invited"
      || refreshed.membership === "Banned"
    ) {
      return refreshed;
    }
    const preservePreviousRule =
      refreshed.join_rule === "Unknown" && previous && previous.join_rule !== "Unknown";
    return {
      ...refreshed,
      membership: refreshed.membership === "Knocked" ? "Left" : refreshed.membership,
      ...(preservePreviousRule
        ? {
            join_rule: previous.join_rule,
            join_rule_raw: previous.join_rule_raw,
            allowed_room_ids: previous.allowed_room_ids,
            can_join_restricted: previous.can_join_restricted,
          }
        : {}),
    };
  }
  return previous ? { ...previous, membership: "Left" } : null;
}

export function RoomReplacementActionControl({
  action,
  size,
  emphasis = "outline",
  showIcon = false,
  className,
}: {
  action: RoomReplacementAction;
  size: "xs" | "sm" | "lg";
  emphasis?: "outline" | "primary";
  showIcon?: boolean;
  className?: string;
}) {
  const { t } = useTranslation();
  const labels: Record<RoomReplacementActionKind, string> = {
    open: t("timeline.upgrade.oldRoom.openReplacement", { defaultValue: "Open replacement" }),
    join: t("timeline.upgrade.oldRoom.joinReplacement", { defaultValue: "Join replacement" }),
    knock: t("timeline.upgrade.oldRoom.requestAccess", { defaultValue: "Request access" }),
    cancel_knock: t("timeline.upgrade.oldRoom.cancelRequest", { defaultValue: "Cancel request" }),
  };

  const iconSizeClass = size === "lg" ? "size-4" : "size-3.5";
  let icon = null;
  if (action.pending) {
    icon = (
      <Loader2
        aria-hidden="true"
        className={cn(iconSizeClass, "animate-spin motion-reduce:animate-none")}
      />
    );
  } else if (showIcon) {
    if (action.kind === "open" || action.kind === "join") {
      icon = <ArrowRight aria-hidden="true" className={iconSizeClass} />;
    } else if (action.kind === "knock") {
      icon = <ShieldQuestion aria-hidden="true" className={iconSizeClass} />;
    } else {
      icon = <X aria-hidden="true" className={iconSizeClass} />;
    }
  }

  const isCancel = action.kind === "cancel_knock";
  let variant: "default" | "outline" | "destructive-outline" = "outline";
  if (isCancel) {
    variant = "destructive-outline";
  } else if (emphasis === "primary") {
    variant = "default";
  }

  const button = (
    <Button
      type="button"
      size={size}
      variant={variant}
      className={cn(
        !isCancel && emphasis === "outline" && size === "xs" && "text-foreground",
        className,
      )}
      disabled={Boolean(action.pending)}
      aria-busy={action.pending || undefined}
      onClick={action.onAction}
    >
      {icon}
      {labels[action.kind]}
    </Button>
  );

  if (isCancel && size === "lg") {
    return (
      <div className="flex flex-col items-center gap-2">
        <span className="shrink-0 text-xs font-medium text-muted-foreground">
          {t("timeline.upgrade.oldRoom.requestPending", { defaultValue: "Request pending" })}
        </span>
        {button}
      </div>
    );
  }

  return (
    <>
      {isCancel && (
        <span
          className={
            size === "xs"
              ? "mr-1 shrink-0 text-xs text-muted-foreground"
              : "shrink-0 text-xs font-medium text-foreground"
          }
        >
          {t("timeline.upgrade.oldRoom.requestPending", { defaultValue: "Request pending" })}
        </span>
      )}
      {button}
    </>
  );
}
