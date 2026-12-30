import type { TFunction } from "i18next";
import {
  BellOff,
  ChevronDown,
  ChevronRight,
  Hash,
  LockKeyhole,
  Network,
  Sparkles,
  Users,
  Volume2,
} from "lucide-react";
import {
  forwardRef,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { Avatar } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { NotificationBadge } from "@/components/ui/notification-badge";
import {
  RoomType,
  type RoomSummary,
  type SpaceBranchRoom,
  type SpaceSummary,
} from "@/core/types";
import { RoomContextMenu } from "@/features/rooms";
import { cn } from "@/lib/utils";
import {
  roomUnreadKey,
  spaceUnreadKey,
  useNotificationStore,
} from "@/stores/notification-store";
import { SpaceContextMenu } from "../../context-actions/space-context-menu";
import { colorForSpaceEntityId } from "../../model/space-page";
import {
  spaceContentsAccessStatus,
  spaceContentsAction,
  type SpaceContentsAccessStatus,
  type SpaceContentsAction,
} from "../model/space-contents-action";
import type { SpaceChildReplacementInfo } from "../model/space-room-upgrades";
import type { VisibleSpaceRoomRow } from "../model/visible-space-rows";
import {
  SpaceContentsCandidateRow,
  SpaceContentsManageRow,
  type SpaceContentsCandidateRowProps,
  type SpaceContentsManageRowProps,
} from "./space-contents-row-variants";
export type { SpaceContentsCandidate } from "../model/space-contents-candidate";

type SpaceContentsHomeRowProps = {
  variant: "home";
  canEditChildren?: boolean;
  clientId: string;
  focused: boolean;
  joinedRoom?: RoomSummary | null;
  joinedRoomIds?: ReadonlySet<string>;
  joinedSpace?: SpaceSummary | null;
  replacement?: SpaceChildReplacementInfo | null;
  row: VisibleSpaceRoomRow;
  showExpandColumn?: boolean;
  onActivate: (row: VisibleSpaceRoomRow) => void;
  onFocus: (row: VisibleSpaceRoomRow) => void;
  onKeyDown: (
    event: KeyboardEvent<HTMLDivElement>,
    row: VisibleSpaceRoomRow,
  ) => void;
  onToggle: (row: VisibleSpaceRoomRow) => void;
};

type SpaceContentsRowProps =
  | SpaceContentsHomeRowProps
  | SpaceContentsManageRowProps
  | SpaceContentsCandidateRowProps;

type ActionableSpaceContentsAction = Exclude<
  SpaceContentsAction,
  "pending" | "unavailable"
>;

function actionLabel(
  action: ActionableSpaceContentsAction,
  t: TFunction,
): string {
  switch (action) {
    case "openRoom":
    case "openSpace":
      return t("spaces.contents.actions.open", { defaultValue: "Open" });
    case "join":
      return t("spaces.contents.actions.join", { defaultValue: "Join" });
    case "knock":
      return t("spaces.contents.actions.request", { defaultValue: "Request" });
    case "invite":
      return t("spaces.contents.actions.viewInvite", {
        defaultValue: "View invite",
      });
  }
}

function actionVariant(
  action: ActionableSpaceContentsAction,
): "default" | "secondary" | "ghost" {
  switch (action) {
    case "join":
    case "knock":
      return "default";
    case "invite":
      return "secondary";
    case "openRoom":
    case "openSpace":
      return "ghost";
  }
}

function accessStatusLabel(
  status: SpaceContentsAccessStatus,
  t: TFunction,
): string {
  switch (status) {
    case "inviteOnly":
      return t("spaces.contents.status.inviteOnly", {
        defaultValue: "Invite only",
      });
    case "private":
      return t("spaces.contents.status.private", {
        defaultValue: "Private",
      });
    case "restricted":
      return t("spaces.contents.status.restricted", {
        defaultValue: "Restricted",
      });
    case "requested":
      return t("spaces.contents.status.requested", {
        defaultValue: "Requested",
      });
    case "banned":
      return t("spaces.contents.status.banned", {
        defaultValue: "Banned",
      });
    case "limited":
      return t("spaces.contents.status.limited", {
        defaultValue: "Limited access",
      });
  }
}

function roomTypeIcon(roomType: RoomType) {
  if (roomType === RoomType.VoipRoom) return Volume2;
  if (roomType === RoomType.Space) return Network;
  return Hash;
}

function effectiveHomeRoom(
  room: SpaceBranchRoom,
  replacement: SpaceChildReplacementInfo | null | undefined,
  canEditChildren: boolean,
): SpaceBranchRoom {
  if (!replacement?.isJoinedToSuccessor) {
    return room;
  }

  let next: SpaceBranchRoom = {
    ...room,
    membership: "Joined",
  };
  if (!canEditChildren && replacement.successorSummary) {
    if (replacement.successorSummary.kind === "space") {
      const space = replacement.successorSummary.space;
      next = {
        ...next,
        room_id: space.space_id,
        display_name: space.display_name,
        topic: space.topic ?? next.topic,
        avatar_url: space.avatar_url ?? next.avatar_url,
        room_type: RoomType.Space,
      };
    } else {
      const joinedRoom = replacement.successorSummary.room;
      next = {
        ...next,
        room_id: joinedRoom.room_id,
        display_name: joinedRoom.display_name,
        topic: joinedRoom.topic ?? next.topic,
        avatar_url: joinedRoom.avatar_url ?? next.avatar_url,
        room_type: joinedRoom.room_type,
      };
    }
  }
  return next;
}

const SpaceContentsHomeRow = forwardRef<
  HTMLDivElement,
  SpaceContentsHomeRowProps
>(function SpaceContentsHomeRow(
  {
    canEditChildren = false,
    clientId,
    focused,
    joinedRoom = null,
    joinedRoomIds,
    joinedSpace = null,
    replacement = null,
    row,
    showExpandColumn = row.expandable,
    onActivate,
    onFocus,
    onKeyDown,
    onToggle,
  },
  ref,
) {
  const { t } = useTranslation();
  const displayRoom = effectiveHomeRoom(row.room, replacement, canEditChildren);
  const action = spaceContentsAction(displayRoom, joinedRoomIds);
  const accessStatus = spaceContentsAccessStatus(displayRoom, joinedRoomIds);
  const isSpace = displayRoom.room_type === RoomType.Space;
  const isOpenAction = action === "openRoom" || action === "openSpace";
  const showReplacedBadge = Boolean(
    replacement && (canEditChildren || !replacement.isJoinedToSuccessor),
  );
  const joinedSpaceNotificationKey = isSpace && joinedSpace
    ? spaceUnreadKey(clientId, joinedSpace.space_id)
    : null;
  const joinedRoomNotificationKey = !isSpace && joinedRoom && joinedRoom.membership === "Joined"
    ? roomUnreadKey(clientId, joinedRoom.room_id)
    : null;
  const parentSpaceNotificationKey = spaceUnreadKey(clientId, row.parentSpaceId);
  const spaceNotification = useNotificationStore((state) =>
    joinedSpaceNotificationKey
      ? state.spaceNotifications[joinedSpaceNotificationKey]
      : undefined,
  );
  const roomUnreadState = useNotificationStore((state) =>
    joinedRoomNotificationKey
      ? state.roomUnread[joinedRoomNotificationKey]
      : undefined,
  );
  const isSpaceMuted = spaceNotification?.notification_mode === "Muted";
  const isParentSpaceMuted = useNotificationStore(
    (state) => state.spaceNotifications[parentSpaceNotificationKey]?.notification_mode === "Muted",
  );
  const isMuted = (isSpace ? isSpaceMuted : joinedRoom?.push_rule === "DontNotify")
    && !isParentSpaceMuted;

  let effectiveUnread = 0;
  let effectiveHighlights = 0;
  let isMarkedUnread = false;
  if (isSpace && joinedSpace && spaceNotification) {
    effectiveUnread = spaceNotification.unread_count;
    effectiveHighlights = spaceNotification.highlight_count;
  } else if (!isSpace && joinedRoom && joinedRoom.membership === "Joined") {
    const rawUnread = roomUnreadState?.unread ?? joinedRoom.unread_count;
    const rawHighlights = roomUnreadState?.highlights ?? joinedRoom.highlight_count;
    isMarkedUnread = joinedRoom.is_marked_unread === true;
    if (joinedRoom.push_rule === "Notify") {
      effectiveUnread = rawUnread;
      effectiveHighlights = rawHighlights;
    } else if (joinedRoom.push_rule === "MentionsOnly") {
      effectiveHighlights = rawHighlights;
    }
  }

  let unreadIndicator: ReactNode = null;
  if (effectiveHighlights > 0) {
    unreadIndicator = (
      <NotificationBadge
        count={effectiveHighlights}
        size="sm"
        data-slot="space-contents-mention-badge"
        className="shrink-0"
        aria-label={t("inbox.mentionCount", {
          defaultValue: "{{count}} unread mentions",
          defaultValue_one: "{{count}} unread mention",
          count: effectiveHighlights,
        })}
      />
    );
  } else if (effectiveUnread > 0) {
    unreadIndicator = (
      <Badge
        data-slot="space-contents-unread-badge"
        className="h-5 shrink-0 py-0 tabular-nums"
        aria-label={t("inbox.unreadCount", {
          defaultValue: "{{count}} unread",
          count: effectiveUnread,
        })}
      >
        {effectiveUnread}
      </Badge>
    );
  } else if (isMarkedUnread) {
    unreadIndicator = (
      <span
        data-slot="space-contents-marked-unread-dot"
        className="size-2 shrink-0 rounded-full bg-primary"
        aria-label={t("inbox.markedUnread", { defaultValue: "Marked unread" })}
      />
    );
  }
  const indentation = Math.max(0, row.level - 1) * 24;
  const secondary =
    displayRoom.topic?.trim()
    || displayRoom.canonical_alias?.trim()
    || null;
  const TypeIcon = roomTypeIcon(displayRoom.room_type);

  let expandControl: ReactNode = null;
  if (showExpandColumn) {
    if (row.expandable) {
      const toggleLabel = row.expanded
        ? t("spaces.contents.collapse", {
            name: row.room.display_name,
            defaultValue: "Collapse {{name}}",
          })
        : t("spaces.contents.expand", {
            name: row.room.display_name,
            defaultValue: "Expand {{name}}",
          });
      expandControl = (
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="shrink-0 rounded-lg text-muted-foreground motion-reduce:transition-none"
          aria-label={toggleLabel}
          onClick={(event) => {
            event.stopPropagation();
            onToggle(row);
          }}
        >
          {row.expanded
            ? <ChevronDown aria-hidden="true" className="h-4 w-4" />
            : <ChevronRight aria-hidden="true" className="h-4 w-4" />}
        </Button>
      );
    } else {
      expandControl = <span aria-hidden="true" className="w-7 shrink-0" />;
    }
  }

  let trailingControl: ReactNode;
  if (accessStatus !== null) {
    trailingControl = (
      <Badge
        variant="outline"
        className={cn(
          "h-7 shrink-0 rounded-lg px-2.5 text-xs font-medium",
          accessStatus === "banned"
            ? "border-destructive/30 text-destructive"
            : "text-muted-foreground",
        )}
      >
        {accessStatusLabel(accessStatus, t)}
      </Badge>
    );
  } else {
    const actionable = action as ActionableSpaceContentsAction;
    trailingControl = (
      <Button
        type="button"
        size="sm"
        variant={actionVariant(actionable)}
        className={cn(
          "h-8 shrink-0 rounded-lg px-3 text-xs",
          isOpenAction
            && "gap-1 pr-2 text-muted-foreground group-hover:text-foreground",
        )}
        onClick={(event) => {
          event.stopPropagation();
          onActivate(row);
        }}
      >
        {actionLabel(actionable, t)}
        {isOpenAction ? (
          <ChevronRight aria-hidden="true" className="h-3.5 w-3.5" />
        ) : null}
      </Button>
    );
  }

  const rowElement = (
    <div
      ref={ref}
      role="treeitem"
      aria-level={row.level}
      aria-expanded={row.expandable ? row.expanded : undefined}
      aria-selected={focused}
      tabIndex={focused ? 0 : -1}
      className={cn(
        "group relative flex min-h-14 cursor-pointer items-center gap-3 border-b border-border/55 px-5 py-2 outline-none transition-none [content-visibility:auto] [contain-intrinsic-block-size:auto_3.5rem] motion-reduce:transition-none last:border-b-0",
        "hover:bg-muted/40 focus-visible:bg-muted/50 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary/60",
      )}
      style={{ paddingLeft: 20 + indentation }}
      onClick={() => onActivate(row)}
      onFocus={() => onFocus(row)}
      onKeyDown={(event) => onKeyDown(event, row)}
    >
      {row.level > 1 ? (
        <span
          aria-hidden="true"
          className="absolute bottom-0 top-0 w-px bg-border/60"
          style={{ left: 10 + indentation }}
        />
      ) : null}

      {expandControl}

      <Avatar
        src={displayRoom.avatar_url}
        fallback={displayRoom.display_name}
        fallbackColor={colorForSpaceEntityId(displayRoom.room_id)}
        alt={displayRoom.display_name}
        clientId={clientId}
        size="lg"
        shape={isSpace ? "square" : "round"}
        className="h-9 w-9 data-[size=lg]:size-9"
      />

      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-1.5">
          <TypeIcon
            aria-hidden="true"
            className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
          />
          <span className="truncate text-sm font-medium text-foreground">
            {displayRoom.display_name}
          </span>
          {isMuted ? (
            <BellOff
              aria-hidden="true"
              data-slot="space-contents-muted-icon"
              className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
            />
          ) : null}
          {showReplacedBadge ? (
            <Badge
              variant="outline"
              className="h-5 shrink-0 border-warning/30 bg-warning/10 px-1.5 text-[10px] text-warning"
            >
              {t("spaces.contents.replaced", {
                defaultValue: "Replaced",
              })}
            </Badge>
          ) : null}
          {displayRoom.suggested ? (
            <Badge
              variant="secondary"
              className="h-5 shrink-0 gap-1 px-1.5 text-[10px]"
            >
              <Sparkles aria-hidden="true" className="h-3 w-3" />
              {t("spaces.contents.suggested", {
                defaultValue: "Suggested",
              })}
            </Badge>
          ) : null}
          {row.repeatedAncestor ? (
            <Badge variant="outline" className="h-5 shrink-0 text-[10px]">
              {t("spaces.contents.alreadyInPath", {
                defaultValue: "Already in this path",
              })}
            </Badge>
          ) : null}
        </div>
        {secondary ? (
          <p className="mt-0.5 truncate text-xs text-muted-foreground">
            {secondary}
          </p>
        ) : null}
      </div>

      {unreadIndicator}

      <div className="hidden shrink-0 items-center gap-3 text-xs text-muted-foreground tabular-nums md:flex">
        {isSpace && row.room.children_count > 0 ? (
          <span className="inline-flex items-center gap-1">
            <Network aria-hidden="true" className="h-3.5 w-3.5" />
            {row.room.children_count}
          </span>
        ) : null}
        {row.room.num_joined_members > 0 ? (
          <span className="inline-flex items-center gap-1">
            <Users aria-hidden="true" className="h-3.5 w-3.5" />
            {row.room.num_joined_members}
          </span>
        ) : null}
        {row.depthLimited ? (
          <span className="inline-flex items-center gap-1">
            <LockKeyhole aria-hidden="true" className="h-3.5 w-3.5" />
            {t("spaces.contents.depthLimit", {
              defaultValue: "Open to continue",
            })}
          </span>
        ) : null}
      </div>

      {trailingControl}
    </div>
  );

  if (isSpace && joinedSpace) {
    return <SpaceContextMenu space={joinedSpace}>{rowElement}</SpaceContextMenu>;
  }
  if (!isSpace && joinedRoom) {
    return <RoomContextMenu room={joinedRoom} enabled>{rowElement}</RoomContextMenu>;
  }
  return rowElement;
});

export const SpaceContentsRow = forwardRef<
  HTMLDivElement,
  SpaceContentsRowProps
>(function SpaceContentsRow(props, ref) {
  if (props.variant === "manage") {
    return <SpaceContentsManageRow {...props} />;
  }
  if (props.variant === "candidate") {
    return <SpaceContentsCandidateRow {...props} />;
  }
  return <SpaceContentsHomeRow {...props} ref={ref} />;
});
