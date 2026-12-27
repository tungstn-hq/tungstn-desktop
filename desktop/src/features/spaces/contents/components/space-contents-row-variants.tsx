import {
  Check,
  Hash,
  Loader2,
  Network,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Avatar } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  RoomType,
} from "@/core/types";
import { cn } from "@/lib/utils";
import { colorForSpaceEntityId } from "../../model/space-page";
import { spaceMembershipLabel } from "../model/space-contents-action";
import {
  spaceContentsCandidateId,
  type SpaceContentsCandidate,
} from "../model/space-contents-candidate";
import type { SpaceChildReplacementInfo } from "../model/space-room-upgrades";
import type { VisibleSpaceRoomRow } from "../model/visible-space-rows";

export type SpaceContentsManageRowProps = {
  variant: "manage";
  clientId: string;
  row: VisibleSpaceRoomRow;
  busy: boolean;
  canRemove: boolean;
  canUpdateLink?: boolean;
  error?: string | null;
  replacement?: SpaceChildReplacementInfo | null;
  updating?: boolean;
  onRemove: (row: VisibleSpaceRoomRow) => void;
  onUpdateLink?: (
    row: VisibleSpaceRoomRow,
    replacement: SpaceChildReplacementInfo,
  ) => void;
};

export type SpaceContentsCandidateRowProps = {
  variant: "candidate";
  candidate: SpaceContentsCandidate;
  clientId: string;
  disabled: boolean;
  error?: string | null;
  selected: boolean;
  onToggle: (candidate: SpaceContentsCandidate) => void;
};

export function SpaceContentsManageRow({
  busy,
  canRemove,
  canUpdateLink = false,
  clientId,
  error,
  onRemove,
  onUpdateLink,
  replacement = null,
  row,
  updating = false,
}: SpaceContentsManageRowProps) {
  const { t } = useTranslation();
  const isSpace = row.room.room_type === RoomType.Space;
  const showUpdateButton = Boolean(
    canUpdateLink
    && replacement
    && replacement.canUpdateLink
    && !replacement.successorAlreadyInBranch
    && onUpdateLink,
  );

  let replacementNote: string | null = null;
  if (replacement) {
    if (replacement.successorAlreadyInBranch) {
      replacementNote = t("spaceSettings.contents.replacementAlreadyLinked", {
        defaultValue: "Replacement is already in this space. You can remove this old link.",
      });
    } else if (replacement.isJoinedToSuccessor) {
      let replacementName = replacement.successorId;
      if (replacement.successorSummary?.kind === "space") {
        replacementName = replacement.successorSummary.space.display_name;
      } else if (replacement.successorSummary?.kind === "room") {
        replacementName = replacement.successorSummary.room.display_name;
      }
      replacementNote = t("spaceSettings.contents.replacedBy", {
        name: replacementName,
        defaultValue: "Replaced by {{name}}",
      });
    } else {
      replacementNote = t("spaceSettings.contents.joinReplacementToUpdate", {
        defaultValue: "Join the replacement first to update this link.",
      });
    }
  }

  const updateButtonIcon = updating
    ? <Loader2 className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" />
    : <RefreshCw className="h-3.5 w-3.5" />;
  const updateButtonLabel = updating
    ? t("spaceSettings.contents.updatingLink", {
        defaultValue: "Updating…",
      })
    : t("spaceSettings.contents.updateLink", {
        defaultValue: "Update link",
      });

  return (
    <div className="flex items-center gap-3 border-b border-border/55 px-4 py-3 last:border-b-0">
      <Avatar
        src={row.room.avatar_url}
        fallback={row.room.display_name}
        fallbackColor={colorForSpaceEntityId(row.room.room_id)}
        alt={row.room.display_name}
        clientId={clientId}
        size="md"
        shape={isSpace ? "square" : "round"}
      />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-sm font-medium">
            {row.room.display_name}
          </span>
          <Badge variant="secondary" className="h-5 shrink-0 text-[10px]">
            {spaceMembershipLabel(row.room.membership)}
          </Badge>
          {replacement ? (
            <Badge
              variant="outline"
              className="h-5 shrink-0 border-warning/30 bg-warning/10 text-[10px] text-warning"
            >
              {t("spaces.contents.replaced", {
                defaultValue: "Replaced",
              })}
            </Badge>
          ) : null}
        </div>
        <p className="mt-0.5 truncate text-xs text-muted-foreground">
          {isSpace
            ? t("spaceSettings.contents.childType.space", {
                defaultValue: "Subspace",
              })
            : t("spaceSettings.contents.childType.room", {
                defaultValue: "Room",
              })}
          {" · "}
          {row.room.room_id}
        </p>
        {replacementNote ? (
          <p className="mt-0.5 truncate text-xs text-warning">
            {replacementNote}
          </p>
        ) : null}
        {error && <p className="mt-1 text-xs text-destructive">{error}</p>}
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {showUpdateButton && replacement && onUpdateLink ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-8 shrink-0 px-2.5 text-xs"
            disabled={busy || updating}
            onClick={() => onUpdateLink(row, replacement)}
          >
            {updateButtonIcon}
            {updateButtonLabel}
          </Button>
        ) : null}
        <Button
          type="button"
          size="icon"
          variant="destructive-ghost"
          className="shrink-0"
          disabled={!canRemove || busy || updating}
          onClick={() => onRemove(row)}
          aria-label={t("spaceSettings.contents.removeChild", {
            defaultValue: "Remove from space",
          })}
        >
          {busy
            ? <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" />
            : <Trash2 className="h-4 w-4" />}
        </Button>
      </div>
    </div>
  );
}

export function SpaceContentsCandidateRow({
  candidate,
  clientId,
  disabled,
  error,
  onToggle,
  selected,
}: SpaceContentsCandidateRowProps) {
  const isSpace = candidate.kind === "space";
  const roomId = spaceContentsCandidateId(candidate);
  const secondary = candidate.value.topic?.trim() || roomId;
  return (
    <Button
      type="button"
      variant="ghost"
      size="inline"
      role="checkbox"
      aria-checked={selected}
      disabled={disabled}
      className={cn(
        "w-full justify-start gap-3 whitespace-normal rounded-none border-b border-border/55 px-4 py-3 text-left shadow-none motion-reduce:transition-none last:border-b-0",
        "focus-visible:bg-muted/50 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary/60",
        selected && "bg-primary/5",
      )}
      onClick={() => onToggle(candidate)}
    >
      <span
        aria-hidden
        className={cn(
          "grid h-5 w-5 shrink-0 place-items-center rounded-md border text-primary-foreground transition-colors motion-reduce:transition-none",
          selected ? "border-primary bg-primary" : "border-border bg-background",
        )}
      >
        {selected && <Check className="h-3.5 w-3.5" />}
      </span>
      <Avatar
        src={candidate.value.avatar_url}
        fallback={candidate.value.display_name}
        fallbackColor={colorForSpaceEntityId(roomId)}
        alt={candidate.value.display_name}
        clientId={clientId}
        size="md"
        shape={isSpace ? "square" : "round"}
      />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          {isSpace
            ? <Network className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            : <Hash className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />}
          <span className="truncate text-sm font-medium">
            {candidate.value.display_name}
          </span>
        </div>
        <p className="mt-0.5 truncate text-xs text-muted-foreground">
          {secondary}
        </p>
        {error && <p className="mt-1 text-xs text-destructive">{error}</p>}
      </div>
    </Button>
  );
}
