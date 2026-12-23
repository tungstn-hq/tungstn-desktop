import {
  Ban,
  CheckCircle2,
  CircleAlert,
  DoorOpen,
  Hash,
  Hourglass,
  LockKeyhole,
  MailOpen,
  Network,
  ShieldQuestion,
  TriangleAlert,
  Volume2,
  type LucideIcon,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Avatar } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { RoomType, type RoomAccessPreview } from "@/core/types";
import {
  classifyJoinPreview,
  resolveJoinTargetDisplayName,
  type JoinPreviewKind,
  type RoomJoinErrorDescriptor,
} from "@/lib/room-join";
import { cn } from "@/lib/utils";

export type ComposerJoinPreviewStripState =
  | {
    status: "valid";
    address: string;
    preview: RoomAccessPreview;
  }
  | {
    status: "error";
    address: string;
    error: RoomJoinErrorDescriptor;
  };

export interface ComposerJoinPreviewStripProps {
  state: ComposerJoinPreviewStripState;
  onRetry: () => void;
  onJoinAnyway: () => void;
  onOpenJoinDialog: (address: string) => void;
}

type StripBadgeTone = "success" | "info" | "warning" | "destructive" | "neutral";

const BADGE_TONE_CLASS_NAMES: Record<StripBadgeTone, string> = {
  success: "border-success/40 bg-success/10 text-foreground",
  info: "border-primary/40 bg-primary/10 text-foreground",
  warning: "border-warning/45 bg-warning/15 text-foreground",
  destructive: "border-destructive/45 bg-destructive/10 text-destructive",
  neutral: "border-border/70 bg-muted/60 text-muted-foreground",
};

const BADGE_ICON_CLASS_NAMES: Record<StripBadgeTone, string> = {
  success: "text-success",
  info: "text-primary",
  warning: "text-warning",
  destructive: "text-destructive",
  neutral: "text-muted-foreground",
};

interface ResolvedBadgePresentation {
  icon: LucideIcon;
  tone: StripBadgeTone;
  label: string;
}

function getPreviewKindPresentation(
  roomType: RoomType,
  labels: { space: string; voice: string; room: string },
): { icon: LucideIcon; label: string } {
  if (roomType === RoomType.Space) {
    return { icon: Network, label: labels.space };
  }
  if (roomType === RoomType.VoipRoom) {
    return { icon: Volume2, label: labels.voice };
  }
  return { icon: Hash, label: labels.room };
}

function getResolvedBadgePresentation(
  kind: JoinPreviewKind,
  labels: Record<JoinPreviewKind, string>,
): ResolvedBadgePresentation {
  switch (kind) {
    case "joinable":
      return { icon: DoorOpen, tone: "success", label: labels.joinable };
    case "already-joined":
      return { icon: CheckCircle2, tone: "info", label: labels["already-joined"] };
    case "invited":
      return { icon: MailOpen, tone: "info", label: labels.invited };
    case "knockable":
      return { icon: ShieldQuestion, tone: "warning", label: labels.knockable };
    case "knock-pending":
      return { icon: Hourglass, tone: "info", label: labels["knock-pending"] };
    case "blocked-invite":
      return { icon: LockKeyhole, tone: "warning", label: labels["blocked-invite"] };
    case "blocked-restricted":
      return { icon: LockKeyhole, tone: "warning", label: labels["blocked-restricted"] };
    case "banned":
      return { icon: Ban, tone: "destructive", label: labels.banned };
    case "limited":
      return { icon: ShieldQuestion, tone: "neutral", label: labels.limited };
  }
}

export function ComposerJoinPreviewStrip({
  state,
  onRetry,
  onJoinAnyway,
  onOpenJoinDialog,
}: ComposerJoinPreviewStripProps) {
  const { t } = useTranslation();

  if (state.status === "error") {
    const isDestructive = state.error.tone === "destructive";
    const ErrorIcon = isDestructive ? CircleAlert : TriangleAlert;

    return (
      <div
        role={isDestructive ? "alert" : "status"}
        data-composer-join-preview-strip="error"
        data-composer-join-error-category={state.error.category}
        className={cn(
          "composer-autocomplete-enter absolute bottom-full left-0 z-30 mb-2 flex min-h-14 w-full items-center gap-3 rounded-xl border bg-card px-3 py-2.5 shadow-lg",
          isDestructive ? "border-destructive/45" : "border-warning/45",
        )}
      >
        <ErrorIcon
          aria-hidden="true"
          className={cn(
            "size-4 shrink-0",
            isDestructive ? "text-destructive" : "text-warning",
          )}
        />
        <span className="min-w-0 flex-1 truncate text-sm text-foreground">
          {state.error.message}
        </span>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={onRetry}
          >
            {t("common.actions.retry", { defaultValue: "Retry" })}
          </Button>
          {state.error.canJoinAnyway && (
            <Button
              type="button"
              size="xs"
              variant="secondary"
              onClick={onJoinAnyway}
            >
              {t("timeline.composer.join.joinAnyway", { defaultValue: "Join Anyway" })}
            </Button>
          )}
        </div>
      </div>
    );
  }

  const { preview, address } = state;
  const previewKind = classifyJoinPreview(preview);
  const displayName = resolveJoinTargetDisplayName(address, preview, preview.room_id);
  const isSpace = preview.room_type === RoomType.Space;
  const kindMeta = getPreviewKindPresentation(preview.room_type, {
    space: t("roomList.kinds.space", { defaultValue: "Space" }),
    voice: t("roomList.sections.voice", { defaultValue: "Voice" }),
    room: t("roomList.kinds.room", { defaultValue: "Room" }),
  });
  const KindIcon = kindMeta.icon;
  const badge = getResolvedBadgePresentation(previewKind, {
    joinable: t("timeline.composer.join.badges.joinable", { defaultValue: "Joinable" }),
    "already-joined": t("timeline.composer.join.badges.alreadyJoined", { defaultValue: "Already joined" }),
    invited: t("timeline.composer.join.badges.invited", { defaultValue: "Invited" }),
    knockable: t("timeline.composer.join.badges.approvalRequired", { defaultValue: "Approval required" }),
    "knock-pending": t("timeline.composer.join.badges.requestPending", { defaultValue: "Request pending" }),
    "blocked-invite": t("timeline.composer.join.badges.inviteOnly", { defaultValue: "Invite only" }),
    "blocked-restricted": t("timeline.composer.join.badges.spaceMembersOnly", { defaultValue: "Space members only" }),
    banned: t("timeline.composer.join.badges.banned", { defaultValue: "Banned" }),
    limited: t("timeline.composer.join.badges.detailsUnavailable", { defaultValue: "Details unavailable" }),
  });
  const BadgeIcon = badge.icon;
  const subtitle = previewKind === "limited"
    ? t("timeline.composer.join.previewUnavailable", {
      defaultValue: "Preview unavailable — you can still try joining",
    })
    : preview.topic?.trim() || preview.address || preview.room_id;

  return (
    <div
      role="status"
      data-composer-join-preview-strip="valid"
      data-composer-join-preview-kind={previewKind}
      className="composer-autocomplete-enter absolute bottom-full left-0 z-30 mb-2 flex min-h-14 w-full items-center gap-3 rounded-xl border border-border bg-card px-3 py-2.5 shadow-lg"
    >
      <Avatar
        src={preview.avatar_url}
        fallback={displayName}
        alt={displayName}
        clientId={preview.client_id}
        size="md"
        shape={isSpace ? "square" : "round"}
      />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-1.5">
          <span
            className="truncate text-sm font-semibold text-foreground"
            data-composer-join-preview-name
          >
            {displayName}
          </span>
          <span className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
            <KindIcon aria-hidden="true" className="size-3.5" />
            <span>{kindMeta.label}</span>
          </span>
          {preview.member_count > 0 && (
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
              {"· "}
              {t("roomList.addRoom.join.memberCount", {
                count: preview.member_count,
                defaultValue: "{{count}} members",
              })}
            </span>
          )}
        </div>
        <p className="truncate text-xs text-muted-foreground">
          {subtitle}
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {previewKind === "knockable" && (
          <Button
            type="button"
            size="xs"
            variant="link"
            className="h-auto px-1 text-xs"
            onClick={() => onOpenJoinDialog(address)}
          >
            {t("timeline.composer.join.addNote", { defaultValue: "Add note…" })}
          </Button>
        )}
        {previewKind === "knock-pending" && (
          <Button
            type="button"
            size="xs"
            variant="link"
            className="h-auto px-1 text-xs"
            onClick={() => onOpenJoinDialog(address)}
          >
            {t("timeline.composer.join.manage", { defaultValue: "Manage…" })}
          </Button>
        )}
        <Badge
          variant="outline"
          className={cn(
            "shrink-0 gap-1.5 font-medium",
            BADGE_TONE_CLASS_NAMES[badge.tone],
          )}
          data-composer-join-preview-badge={previewKind}
        >
          <BadgeIcon
            aria-hidden="true"
            className={cn("size-3.5", BADGE_ICON_CLASS_NAMES[badge.tone])}
          />
          <span>{badge.label}</span>
        </Badge>
      </div>
    </div>
  );
}
