import {
  ChevronDown,
  ChevronRight,
  Hash,
  LockKeyhole,
  Network,
  Sparkles,
  Users,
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
import { RoomType } from "@/core/types";
import { cn } from "@/lib/utils";
import { colorForSpaceEntityId } from "../../model/space-page";
import {
  spaceContentsAction,
  type SpaceContentsAction,
} from "../model/space-contents-action";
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
  clientId: string;
  focused: boolean;
  row: VisibleSpaceRoomRow;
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

function actionLabel(action: SpaceContentsAction): string {
  switch (action) {
    case "openRoom":
    case "openSpace":
      return "Open";
    case "join":
      return "Join";
    case "knock":
      return "Request";
    case "invite":
      return "View invite";
    case "pending":
      return "Requested";
    case "unavailable":
      return "Unavailable";
  }
}

const SpaceContentsHomeRow = forwardRef<
  HTMLDivElement,
  SpaceContentsHomeRowProps
>(function SpaceContentsHomeRow(
  {
    clientId,
    focused,
    row,
    onActivate,
    onFocus,
    onKeyDown,
    onToggle,
  },
  ref,
) {
  const { t } = useTranslation();
  const action = spaceContentsAction(row.room);
  const isSpace = row.room.room_type === RoomType.Space;
  const disabledAction =
    action === "pending" || action === "unavailable";
  const indentation = Math.max(0, row.level - 1) * 24;
  const secondary =
    row.room.topic?.trim()
    || row.room.canonical_alias
    || row.room.room_id;
  let leadingIcon: ReactNode;
  if (row.expandable) {
    leadingIcon = row.expanded
      ? <ChevronDown className="h-4 w-4" />
      : <ChevronRight className="h-4 w-4" />;
  } else if (isSpace) {
    leadingIcon = <Network className="h-4 w-4" />;
  } else {
    leadingIcon = <Hash className="h-4 w-4" />;
  }

  return (
    <div
      ref={ref}
      role="treeitem"
      aria-level={row.level}
      aria-expanded={row.expandable ? row.expanded : undefined}
      aria-selected={focused}
      tabIndex={focused ? 0 : -1}
      className={cn(
        "group relative flex min-h-[4.5rem] items-center gap-3 border-b border-border/55 px-5 py-2.5 outline-none transition-none [content-visibility:auto] [contain-intrinsic-block-size:auto_4.5rem] motion-reduce:transition-none last:border-b-0",
        "hover:bg-muted/40 focus-visible:bg-muted/50 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary/60",
      )}
      style={{ paddingLeft: 20 + indentation }}
      onClick={() => onActivate(row)}
      onFocus={() => onFocus(row)}
      onKeyDown={(event) => onKeyDown(event, row)}
    >
      {row.level > 1 ? (
        <span
          aria-hidden
          className="absolute bottom-0 top-0 w-px bg-border/60"
          style={{ left: 28 + indentation - 24 }}
        />
      ) : null}

      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className={cn(
          "shrink-0 rounded-lg text-muted-foreground motion-reduce:transition-none",
          !row.expandable && "cursor-default opacity-50",
        )}
        aria-label={
          row.expanded
            ? t("spaces.contents.collapse", {
                name: row.room.display_name,
                defaultValue: "Collapse {{name}}",
              })
            : t("spaces.contents.expand", {
                name: row.room.display_name,
                defaultValue: "Expand {{name}}",
              })
        }
        disabled={!row.expandable}
        onClick={(event) => {
          event.stopPropagation();
          onToggle(row);
        }}
      >
        {leadingIcon}
      </Button>

      <Avatar
        src={row.room.avatar_url}
        fallback={row.room.display_name}
        fallbackColor={colorForSpaceEntityId(row.room.room_id)}
        alt={row.room.display_name}
        clientId={clientId}
        size="lg"
        shape={isSpace ? "square" : "round"}
      />

      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-sm font-medium text-foreground">
            {row.room.display_name}
          </span>
          {row.room.suggested ? (
            <Badge
              variant="secondary"
              className="h-5 shrink-0 gap-1 px-1.5 text-[10px]"
            >
              <Sparkles className="h-3 w-3" />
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
        <p className="mt-0.5 truncate text-xs text-muted-foreground">
          {secondary}
        </p>
      </div>

      <div className="hidden shrink-0 items-center gap-3 text-xs text-muted-foreground md:flex">
        {isSpace && row.room.children_count > 0 ? (
          <span className="inline-flex items-center gap-1">
            <Network className="h-3.5 w-3.5" />
            {row.room.children_count}
          </span>
        ) : null}
        {row.room.num_joined_members > 0 ? (
          <span className="inline-flex items-center gap-1">
            <Users className="h-3.5 w-3.5" />
            {row.room.num_joined_members}
          </span>
        ) : null}
        {row.depthLimited ? (
          <span className="inline-flex items-center gap-1">
            <LockKeyhole className="h-3.5 w-3.5" />
            {t("spaces.contents.depthLimit", {
              defaultValue: "Open to continue",
            })}
          </span>
        ) : null}
      </div>

      <Button
        type="button"
        size="sm"
        variant={
          action === "join" || action === "knock" ? "default" : "outline"
        }
        className="h-8 shrink-0 rounded-lg px-3 text-xs"
        disabled={disabledAction}
        onClick={(event) => {
          event.stopPropagation();
          onActivate(row);
        }}
      >
        {actionLabel(action)}
      </Button>
    </div>
  );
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
