import type { ReactNode } from "react";
import {
  ChevronDown,
  ChevronRight,
  Hash,
  Lock,
  Star,
  User,
  Volume2,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Avatar } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { TungstnMark } from "@/components/ui/tungstn-mark";
import type { SoundboardPickerRoomKind } from "@/core/types";
import { cn } from "@/lib/utils";
import { spaceRailAvatarColor } from "@/shared/avatar-gradient";
import type { SoundboardPickerVisualSectionKind } from "./soundboard-picker-rows";

export interface SoundboardSectionHeadingProps {
  clientId: string;
  sectionId: string;
  sectionKind: SoundboardPickerVisualSectionKind;
  displayName: string;
  avatarUrl: string | null;
  sourceId: string | null;
  roomKind: SoundboardPickerRoomKind | null;
  isEncrypted: boolean;
  isCollapsed: boolean;
  isFirstSection: boolean;
  onToggle: (sectionId: string) => void;
}

export interface SoundboardRoomSubheadingProps {
  clientId: string;
  roomId: string;
  displayName: string;
  avatarUrl: string | null;
  roomKind: SoundboardPickerRoomKind;
  isActiveRoom: boolean;
  isEncrypted: boolean;
}

function renderRoomKindGlyph(
  roomKind: SoundboardPickerRoomKind | null,
  isEncrypted: boolean,
  className: string,
): ReactNode {
  if (roomKind === "voice") {
    return <Volume2 className={className} aria-hidden="true" />;
  }
  if (isEncrypted) {
    return <Lock className={className} aria-hidden="true" />;
  }
  return <Hash className={className} aria-hidden="true" />;
}

function renderSectionLeadingIcon(
  props: Pick<
    SoundboardSectionHeadingProps,
    | "clientId"
    | "sectionId"
    | "sectionKind"
    | "displayName"
    | "avatarUrl"
    | "sourceId"
    | "roomKind"
    | "isEncrypted"
  >,
): ReactNode {
  const {
    clientId,
    sectionId,
    sectionKind,
    displayName,
    avatarUrl,
    sourceId,
    roomKind,
    isEncrypted,
  } = props;

  if (sectionKind === "favorites") {
    return (
      <Star
        className="size-3.5 shrink-0 fill-amber-400/20 text-amber-400"
        aria-hidden="true"
      />
    );
  }
  if (sectionKind === "personal") {
    return (
      <User
        className="size-3.5 shrink-0 text-muted-foreground"
        aria-hidden="true"
      />
    );
  }
  if (sectionKind === "built_in") {
    return <TungstnMark className="size-3.5 shrink-0 text-primary" />;
  }
  if (sectionKind === "space" || avatarUrl) {
    return (
      <Avatar
        src={avatarUrl}
        alt=""
        fallback={displayName}
        fallbackColor={spaceRailAvatarColor(sourceId ?? sectionId)}
        clientId={clientId}
        size="xs"
        shape="square"
        className="size-4 rounded-[5px]"
        fallbackClassName="text-[9px] font-bold"
      />
    );
  }
  return renderRoomKindGlyph(
    roomKind,
    isEncrypted,
    "size-3.5 shrink-0 text-muted-foreground",
  );
}

export function SoundboardSectionHeading({
  clientId,
  sectionId,
  sectionKind,
  displayName,
  avatarUrl,
  sourceId,
  roomKind,
  isEncrypted,
  isCollapsed,
  isFirstSection,
  onToggle,
}: SoundboardSectionHeadingProps) {
  const { t } = useTranslation();

  return (
    <div className={cn("pb-1.5", isFirstSection ? "pt-0.5" : "pt-2.5")}>
      <Button
        type="button"
        variant="ghost"
        size="inline"
        data-slot="soundboard-section-heading"
        data-section-id={sectionId}
        data-section-kind={sectionKind}
        aria-expanded={!isCollapsed}
        onClick={() => onToggle(sectionId)}
        className="flex h-7 w-full items-center justify-between gap-1.5 rounded-md px-1 text-left text-xs font-semibold text-foreground hover:bg-accent/50"
      >
        <span className="flex min-w-0 items-center gap-1.5">
          {renderSectionLeadingIcon({
            clientId,
            sectionId,
            sectionKind,
            displayName,
            avatarUrl,
            sourceId,
            roomKind,
            isEncrypted,
          })}
          <span
            data-slot={
              sectionKind === "built_in"
                ? "soundboard-pack-heading"
                : undefined
            }
            className="truncate"
          >
            {displayName}
          </span>
          {sectionKind === "built_in" ? (
            <Badge
              variant="secondary"
              className="shrink-0 px-1.5 py-0 text-[10px] font-normal"
            >
              {t("soundboard.packs.builtinBadge", {
                defaultValue: "Built-in",
              })}
            </Badge>
          ) : null}
        </span>

        {isCollapsed ? (
          <ChevronRight
            className="size-3.5 shrink-0 text-muted-foreground"
            aria-hidden="true"
          />
        ) : (
          <ChevronDown
            className="size-3.5 shrink-0 text-muted-foreground"
            aria-hidden="true"
          />
        )}
      </Button>
    </div>
  );
}

export function SoundboardRoomSubheading({
  clientId,
  roomId,
  displayName,
  avatarUrl,
  roomKind,
  isActiveRoom,
  isEncrypted,
}: SoundboardRoomSubheadingProps) {
  return (
    <div
      data-slot="soundboard-room-subheading"
      data-room-id={roomId}
      data-active-room={isActiveRoom}
      className={cn(
        "flex items-center gap-1.5 px-1 pb-1 pt-1.5 text-[11px] font-medium",
        isActiveRoom ? "text-foreground/85" : "text-muted-foreground",
      )}
    >
      {avatarUrl ? (
        <Avatar
          src={avatarUrl}
          alt=""
          fallback={displayName}
          fallbackColor={spaceRailAvatarColor(roomId)}
          clientId={clientId}
          size="xs"
          shape="square"
          className="size-3.5 rounded-[4px]"
          fallbackClassName="text-[8px] font-bold"
        />
      ) : (
        renderRoomKindGlyph(roomKind, isEncrypted, "size-3 shrink-0")
      )}
      <span className="truncate">{displayName}</span>
    </div>
  );
}
