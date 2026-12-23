import {
  DoorOpen,
  Hash,
  Hourglass,
  Loader2,
  LockKeyhole,
  Network,
  Search,
  ShieldQuestion,
  Users,
  Volume2,
  X,
  type LucideIcon,
} from "lucide-react";
import { useId, useLayoutEffect, useRef, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Avatar } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { StatusPanel } from "@/components/ui/status-panel";
import { Textarea } from "@/components/ui/textarea";
import type { RoomAccessPreview, RoomType } from "@/core/types";
import { RoomType as RoomTypeValue } from "@/core/types";
import { cn } from "@/lib/utils";
import { hasLimitedAccessPreview } from "@/lib/room-join";
import {
  type JoinAccessMode,
  parseMatrixAddress,
} from "../add-room-dialog.model";

type JoinPreviewTone = "success" | "info" | "warning" | "destructive" | "neutral";

interface JoinPreviewStatus {
  icon: LucideIcon;
  label: ReactNode;
  tone: JoinPreviewTone;
}

interface JoinPreviewStatusLabels {
  detailsUnavailable: ReactNode;
  pending: ReactNode;
  requestAccess: ReactNode;
  banned: ReactNode;
  inviteOnly: ReactNode;
  joinable: ReactNode;
}

const statusBadgeClassNames: Record<JoinPreviewTone, string> = {
  success: "border-success/35 bg-success/10 text-foreground",
  info: "border-primary/35 bg-primary/10 text-foreground",
  warning: "border-warning/40 bg-warning/15 text-foreground",
  destructive: "border-destructive/45 bg-destructive/10 text-destructive",
  neutral: "border-border/70 bg-muted/60 text-muted-foreground",
};

const statusIconClassNames: Record<JoinPreviewTone, string> = {
  success: "text-success",
  info: "text-primary",
  warning: "text-warning",
  destructive: "text-destructive",
  neutral: "text-muted-foreground",
};

function getJoinPreviewStatus(
  preview: RoomAccessPreview,
  joinAccessMode: JoinAccessMode,
  labels: JoinPreviewStatusLabels,
): JoinPreviewStatus {
  if (preview.membership === "Banned") {
    return {
      icon: LockKeyhole,
      label: labels.banned,
      tone: "destructive",
    };
  }

  if (hasLimitedAccessPreview(preview)) {
    return {
      icon: ShieldQuestion,
      label: labels.detailsUnavailable,
      tone: "neutral",
    };
  }

  if (joinAccessMode === "pending") {
    return {
      icon: Hourglass,
      label: labels.pending,
      tone: "info",
    };
  }

  if (joinAccessMode === "knock") {
    return {
      icon: ShieldQuestion,
      label: labels.requestAccess,
      tone: "warning",
    };
  }

  if (joinAccessMode === "blocked") {
    return {
      icon: ShieldQuestion,
      label: labels.inviteOnly,
      tone: "neutral",
    };
  }

  return {
    icon: DoorOpen,
    label: labels.joinable,
    tone: "success",
  };
}

function getPreviewKindMeta(
  roomType: RoomType,
  labels: { space: string; voice: string; room: string },
) {
  if (roomType === RoomTypeValue.Space) {
    return { icon: Network, label: labels.space };
  }
  if (roomType === RoomTypeValue.VoipRoom) {
    return { icon: Volume2, label: labels.voice };
  }
  return { icon: Hash, label: labels.room };
}

function AddressPreview({
  parsed,
}: {
  parsed: ReturnType<typeof parseMatrixAddress>;
}) {
  return (
    <div className="shrink-0 whitespace-pre text-sm leading-none">
      {parsed.sigil ? <span className="text-muted-foreground">{parsed.sigil}</span> : null}
      <span className="text-foreground">{parsed.localPart}</span>
      {parsed.colon ? <span className="text-muted-foreground">{parsed.colon}</span> : null}
      {parsed.server ? <span className="text-primary">{parsed.server}</span> : null}
    </div>
  );
}

function AddressInput({
  id,
  describedBy,
  value,
  placeholder,
  autoFocus,
  isPreviewing,
  disabled,
  clearLabel,
  onChange,
  onEnter,
}: {
  id: string;
  describedBy: string;
  value: string;
  placeholder: string;
  autoFocus: boolean;
  isPreviewing: boolean;
  disabled: boolean;
  clearLabel: string;
  onChange: (value: string) => void;
  onEnter: () => void;
}) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const parsed = parseMatrixAddress(value);

  const syncScroll = () => {
    if (inputRef.current && overlayRef.current) {
      overlayRef.current.scrollLeft = inputRef.current.scrollLeft;
    }
  };

  useLayoutEffect(() => {
    syncScroll();
  }, [value]);

  const preview = value ? (
    <AddressPreview parsed={parsed} />
  ) : (
    <span className="truncate text-sm leading-none text-muted-foreground">{placeholder}</span>
  );

  return (
    <div className="relative flex h-9 items-center">
      <Search
        aria-hidden="true"
        className="pointer-events-none absolute left-3 h-4 w-4 text-muted-foreground"
      />
      <div className="pointer-events-none absolute inset-0 select-none border border-transparent pl-9 pr-9">
        <div
          ref={overlayRef}
          className="flex h-full w-full items-center overflow-hidden"
        >
          {preview}
        </div>
      </div>
      <Input
        ref={inputRef}
        id={id}
        autoFocus={autoFocus}
        disabled={disabled}
        aria-describedby={describedBy}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onScroll={syncScroll}
        onSelect={syncScroll}
        onKeyUp={syncScroll}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            onEnter();
          }
        }}
        className="h-9 select-text pl-9 pr-9 text-sm leading-none text-transparent caret-foreground selection:bg-primary/25 selection:text-transparent"
        spellCheck={false}
        autoCapitalize="none"
        autoCorrect="off"
      />
      <div className="absolute right-1.5 flex items-center">
        {isPreviewing && (
          <Loader2
            aria-hidden="true"
            className="mr-1.5 h-3.5 w-3.5 animate-spin text-muted-foreground motion-reduce:animate-none"
          />
        )}
        {!isPreviewing && value && (
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            disabled={disabled}
            aria-label={clearLabel}
            onClick={() => onChange("")}
            className="text-muted-foreground"
          >
            <X aria-hidden="true" className="h-3.5 w-3.5" />
          </Button>
        )}
      </div>
    </div>
  );
}

export function JoinByAddressView({
  address,
  onAddressChange,
  preview,
  isPreviewing,
  isSubmitting,
  autoFocusInput,
  joinAccessMode,
  knockReason,
  onKnockReasonChange,
  onSubmit,
  isSpaceContext,
}: {
  address: string;
  onAddressChange: (value: string) => void;
  preview: RoomAccessPreview | null;
  isPreviewing: boolean;
  isSubmitting: boolean;
  autoFocusInput: boolean;
  joinAccessMode: JoinAccessMode;
  knockReason: string;
  onKnockReasonChange: (value: string) => void;
  onSubmit: () => void;
  isSpaceContext: boolean;
}) {
  const { t } = useTranslation();
  const baseId = useId();
  const addressInputId = `${baseId}-address`;
  const addressHelpId = `${baseId}-address-help`;
  const knockReasonId = `${baseId}-knock-reason`;

  const hasLimitedPreview = preview ? hasLimitedAccessPreview(preview) : false;
  const statusLabels = {
    detailsUnavailable: t("roomList.addRoom.join.status.detailsUnavailable", { defaultValue: "Details unavailable" }),
    pending: t("roomList.addRoom.join.status.pending", { defaultValue: "Request pending" }),
    requestAccess: t("roomList.addRoom.join.status.requestAccess", { defaultValue: "Approval required" }),
    banned: t("roomList.addRoom.join.status.banned", { defaultValue: "Banned" }),
    inviteOnly: t("roomList.addRoom.join.status.inviteOnly", { defaultValue: "Invite required" }),
    joinable: t("roomList.addRoom.join.status.joinable", { defaultValue: "Joinable" }),
  };
  const status = preview ? getJoinPreviewStatus(preview, joinAccessMode, statusLabels) : null;
  const StatusIcon = status?.icon ?? DoorOpen;
  const previewTitle = preview ? (preview.display_name ?? preview.address) : "";
  const isSpacePreview = preview?.room_type === RoomTypeValue.Space;
  const previewKindMeta = preview
    ? getPreviewKindMeta(preview.room_type, {
      space: t("roomList.kinds.space", { defaultValue: "Space" }),
      voice: t("roomList.sections.voice", { defaultValue: "Voice" }),
      room: t("roomList.kinds.room", { defaultValue: "Room" }),
    })
    : null;
  const PreviewKindIcon = previewKindMeta?.icon ?? Hash;

  const handleEnter = () => {
    if (!address.trim() || isSubmitting || joinAccessMode === "blocked") return;
    onSubmit();
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-2">
        <Label htmlFor={addressInputId}>
          {t("roomList.fields.roomOrSpaceAddress", { defaultValue: "Room or Space Address" })}
        </Label>
        <AddressInput
          id={addressInputId}
          describedBy={addressHelpId}
          value={address}
          autoFocus={autoFocusInput}
          isPreviewing={isPreviewing}
          disabled={isSubmitting}
          clearLabel={t("common.actions.clear", { defaultValue: "Clear" })}
          onChange={onAddressChange}
          onEnter={handleEnter}
          placeholder={t("roomList.placeholders.roomOrSpaceAddress", {
            defaultValue: "#room:matrix.org or !roomId:server",
          })}
        />
        <p id={addressHelpId} className="text-xs leading-relaxed text-muted-foreground">
          {isSpaceContext
            ? t("roomList.addRoom.join.spaceContextDescription", {
              defaultValue: "In a space context, the joined room is also linked into that space.",
            })
            : t("roomList.addRoom.join.description", {
              defaultValue: "Join a room or space by alias or room ID.",
            })}
        </p>
      </div>

      {preview && (
        <div className="rounded-xl border border-border/70 bg-background/50 p-4">
          <div className="flex items-start gap-3">
            <Avatar
              src={preview.avatar_url}
              fallback={previewTitle}
              alt={previewTitle}
              clientId={preview.client_id}
              size="lg"
              shape={isSpacePreview ? "square" : "round"}
            />
            <div className="min-w-0 flex-1">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="truncate text-sm font-semibold text-foreground">
                    {previewTitle}
                  </div>
                  <div className="mt-0.5 truncate text-xs text-muted-foreground">
                    {preview.room_id}
                  </div>
                </div>
                {status && (
                  <Badge
                    variant="outline"
                    className={cn(
                      "shrink-0 gap-1.5 font-medium",
                      statusBadgeClassNames[status.tone],
                    )}
                  >
                    <StatusIcon
                      aria-hidden="true"
                      className={cn("h-3.5 w-3.5", statusIconClassNames[status.tone])}
                    />
                    <span>{status.label}</span>
                  </Badge>
                )}
              </div>

              {preview.topic && (
                <p className="mt-2.5 line-clamp-3 text-sm leading-relaxed text-muted-foreground">
                  {preview.topic}
                </p>
              )}
            </div>
          </div>

          <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-border/55 pt-3 text-xs text-muted-foreground">
            {previewKindMeta && (
              <span className="inline-flex items-center gap-1.5">
                <PreviewKindIcon aria-hidden="true" className="h-3.5 w-3.5" />
                <span>{previewKindMeta.label}</span>
              </span>
            )}
            {!hasLimitedPreview && (
              <span className="inline-flex items-center gap-1.5">
                <Users aria-hidden="true" className="h-3.5 w-3.5" />
                <span>
                  {t("roomList.addRoom.join.memberCount", {
                    count: preview.member_count,
                    defaultValue: "{{count}} members",
                  })}
                </span>
              </span>
            )}
            {preview.join_rule_raw && (
              <span className="inline-flex items-center gap-1.5">
                <LockKeyhole aria-hidden="true" className="h-3.5 w-3.5" />
                <span>{preview.join_rule_raw}</span>
              </span>
            )}
          </div>
        </div>
      )}

      {joinAccessMode === "knock" && (
        <div className="flex flex-col gap-2">
          <div className="flex items-baseline justify-between gap-2">
            <Label htmlFor={knockReasonId}>
              {t("roomList.addRoom.join.knockReason", { defaultValue: "Message to moderators" })}
            </Label>
            <span className="text-xs text-muted-foreground">
              {t("roomList.addRoom.fields.optional", { defaultValue: "Optional" })}
            </span>
          </div>
          <Textarea
            id={knockReasonId}
            disabled={isSubmitting}
            value={knockReason}
            onChange={(event) => onKnockReasonChange(event.target.value)}
            rows={3}
            className="select-text rounded-lg"
            placeholder={t("roomList.addRoom.join.knockReasonPlaceholder", {
              defaultValue: "Optional reason for requesting access",
            })}
          />
        </div>
      )}

      {joinAccessMode === "blocked" && (
        <StatusPanel variant={preview?.membership === "Banned" ? "error" : "warning"}>
          {preview?.membership === "Banned"
            ? t("roomList.addRoom.join.banned", {
              defaultValue: "You are banned from this room.",
            })
            : t("roomList.addRoom.join.blocked", {
              defaultValue: "This room is not directly joinable. Ask a room moderator for an invite.",
            })}
        </StatusPanel>
      )}
    </div>
  );
}
