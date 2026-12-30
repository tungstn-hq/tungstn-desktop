import { useId } from "react";
import { ChevronUp } from "lucide-react";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import type {
  RailUnreadCounts,
  SpaceNotificationMode,
  SpaceNotificationSummary,
  SpaceSummary,
} from "@/core/types";
import { SpaceContextMenu } from "@/features/spaces";
import { cn } from "@/lib/utils";
import {
  HomeUnreadBadge,
  NavIcon,
  RailStateIndicator,
  RailTooltip,
  SpaceRailTooltipLabel,
  SPACE_RAIL_ITEM_GAP_CLASS,
  SPACE_RAIL_PADDING_CLASS,
  SPACE_RAIL_PREVIEW_GAP_CLASS,
  spaceRailAvatarColor,
} from "./rail-items";

interface SpaceRailFolderProps {
  parent: SpaceSummary;
  children: readonly SpaceSummary[];
  isExpanded: boolean;
  activeSpaceId: string | null;
  groupUnread: RailUnreadCounts;
  unreadBySpaceId: Readonly<Partial<Record<string, RailUnreadCounts>>>;
  notificationsBySpaceId?: Readonly<Partial<Record<string, SpaceNotificationSummary>>>;
  onToggle: () => void;
  onOpenSpace: (spaceId: string) => void;
}

const MINIATURE_OUTER_CORNER_CLASSES = [
  "rounded-tl-sm",
  "rounded-tr-sm",
  "rounded-bl-sm",
  "rounded-br-sm",
] as const;

function MiniSpaceAvatar({
  space,
  position,
}: {
  space: SpaceSummary;
  position: number;
}) {
  return (
    <span
      data-slot="space-rail-folder-preview-avatar"
      data-space-id={space.space_id}
      className="flex size-full min-h-0 min-w-0"
    >
      <Avatar
        appearance="space-rail"
        src={space.avatar_url}
        alt={space.display_name}
        fallback={space.display_name}
        fallbackColor={spaceRailAvatarColor(space.space_id)}
        clientId={space.client_id}
        size="xs"
        className={cn(
          "size-full rounded-xs",
          MINIATURE_OUTER_CORNER_CLASSES[position],
        )}
      />
    </span>
  );
}

function CollapsedSpaceRailFolder({
  parent,
  children,
  isActive,
  unread,
  notificationMode,
  controlsId,
  onClick,
}: {
  parent: SpaceSummary;
  children: readonly SpaceSummary[];
  isActive: boolean;
  unread: RailUnreadCounts;
  notificationMode?: SpaceNotificationMode;
  controlsId: string;
  onClick: () => void;
}) {
  const hasUnread = unread.unread > 0 || unread.highlights > 0;
  const previewSpaces = [parent, ...children].slice(0, 4);

  return (
    <div className="group/rail-item relative flex h-full w-full items-center justify-center">
      <RailStateIndicator isActive={isActive} hasUnread={hasUnread} />
      <RailTooltip label={<SpaceRailTooltipLabel name={parent.display_name} notificationMode={notificationMode} />}>
        <Button
          type="button"
          variant="rail"
          onClick={onClick}
          aria-label={parent.display_name}
          aria-expanded={false}
          aria-controls={controlsId}
          data-slot="space-rail-folder-trigger"
          className={cn(
            "group/rail-button relative grid size-11 shrink-0 grid-cols-2 grid-rows-2 place-items-center rounded-none p-0 transition-[opacity,transform] duration-150 ease-out motion-reduce:transition-none",
            SPACE_RAIL_PREVIEW_GAP_CLASS,
          )}
        >
          {previewSpaces.map((space, position) => (
            <MiniSpaceAvatar
              key={space.space_id}
              space={space}
              position={position}
            />
          ))}
          {unread.highlights > 0 && (
            <HomeUnreadBadge
              count={unread.highlights}
              surface="container"
              corner="squircle"
            />
          )}
        </Button>
      </RailTooltip>
    </div>
  );
}

export function SpaceRailFolder({
  parent,
  children,
  isExpanded,
  activeSpaceId,
  groupUnread,
  unreadBySpaceId,
  notificationsBySpaceId,
  onToggle,
  onOpenSpace,
}: SpaceRailFolderProps) {
  const reactId = useId();
  const controlsId = `space-rail-folder-${reactId.replaceAll(":", "")}`;
  const groupIsActive =
    activeSpaceId === parent.space_id
    || children.some((space) => space.space_id === activeSpaceId);
  const collapseLabel = `Collapse space: ${parent.display_name}`;

  return (
    <div
      data-slot="space-rail-folder-transition"
      data-state={isExpanded ? "expanded" : "collapsed"}
      className={cn(
        "relative w-full overflow-hidden [interpolate-size:allow-keywords] transition-[height] duration-300 ease-[cubic-bezier(0.33,1,0.68,1)] motion-reduce:transition-none",
        isExpanded ? "h-auto" : "h-14",
      )}
    >
      <div
        data-slot="space-rail-folder-container"
        className={cn(
          "pointer-events-none absolute inset-y-0 left-1/2 z-0 w-14 -translate-x-1/2 rounded-2xl bg-card transition-shadow duration-150 motion-reduce:transition-none",
          isExpanded && "ring-1 ring-inset ring-border/70",
        )}
        aria-hidden
      />

      <div
        data-slot="space-rail-folder-collapsed-content"
        aria-hidden={isExpanded}
        inert={isExpanded ? true : undefined}
        className={cn(
          "absolute inset-x-0 top-0 z-20 flex h-14 items-center transition-[opacity,transform] duration-150 ease-[cubic-bezier(0.33,1,0.68,1)] motion-reduce:transition-none",
          isExpanded
            ? "pointer-events-none scale-95 opacity-0"
            : "scale-100 opacity-100",
        )}
      >
        <SpaceContextMenu space={parent}>
          <div className="flex h-full w-full items-center justify-center">
            <CollapsedSpaceRailFolder
              parent={parent}
              children={children}
              isActive={groupIsActive}
              unread={groupUnread}
              notificationMode={notificationsBySpaceId?.[parent.space_id]?.mode}
              controlsId={controlsId}
              onClick={onToggle}
            />
          </div>
        </SpaceContextMenu>
      </div>

      <div
        id={controlsId}
        data-slot="space-rail-folder"
        data-state={isExpanded ? "expanded" : "collapsed"}
        aria-hidden={!isExpanded}
        inert={isExpanded ? undefined : true}
        className={cn(
          "relative z-10 flex w-full flex-col transition-[opacity,transform] duration-150 ease-[cubic-bezier(0.33,1,0.68,1)] motion-reduce:transition-none",
          SPACE_RAIL_PADDING_CLASS,
          SPACE_RAIL_ITEM_GAP_CLASS,
          isExpanded
            ? "scale-100 opacity-100"
            : "pointer-events-none scale-95 opacity-0",
        )}
      >
        {[parent, ...children].map((space) => {
          const counts = unreadBySpaceId[space.space_id] ?? {
            unread: 0,
            highlights: 0,
          };
          const isParent = space.space_id === parent.space_id;
          return (
            <SpaceContextMenu key={space.space_id} space={space}>
              <div className="relative z-10 flex w-full justify-center">
                <NavIcon
                  id={space.space_id}
                  name={space.display_name}
                  avatarUrl={space.avatar_url}
                  clientId={space.client_id}
                  isActive={activeSpaceId === space.space_id}
                  highlightCount={counts.highlights}
                  unreadCount={counts.unread}
                  showUnreadDot={false}
                  notificationMode={notificationsBySpaceId?.[space.space_id]?.mode}
                  badgeSurface="container"
                  cornerAction={isParent
                    ? {
                        label: collapseLabel,
                        icon: <ChevronUp className="size-3.5" />,
                        expanded: true,
                        controls: controlsId,
                        onClick: onToggle,
                      }
                    : undefined}
                  onClick={() => onOpenSpace(space.space_id)}
                />
              </div>
            </SpaceContextMenu>
          );
        })}
      </div>
    </div>
  );
}
