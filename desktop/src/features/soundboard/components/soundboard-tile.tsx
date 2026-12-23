import type { ReactNode } from "react";
import { AudioLines, Lock, Music2, Play, Star } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { SimpleTooltip } from "@/components/ui/tooltip";
import type { SoundboardItem } from "@/core/types";
import { cn } from "@/lib/utils";
import { scopedEmoticonUrl } from "@/shared/media-thumbnail-cache-url";
import type { SoundboardPickerSoundEntry } from "./soundboard-picker-rows";

export interface SoundboardTileProps {
  clientId: string;
  entry: SoundboardPickerSoundEntry;
  disabledReason: string | null;
  isTriggering: boolean;
  isFavorite: boolean;
  favoriteDisabled: boolean;
  favoriteSlotNumber: number | null;
  boundShortcutTrigger: string | null;
  onTrigger: (entry: SoundboardPickerSoundEntry) => void;
  onAudition: (entry: SoundboardPickerSoundEntry) => void;
  onToggleFavorite: (entry: SoundboardPickerSoundEntry) => void;
}

function renderSoundIcon(clientId: string, item: SoundboardItem): ReactNode {
  const imgSrc = scopedEmoticonUrl(clientId, item.emoji_url);
  if (imgSrc) {
    return (
      <img
        src={imgSrc}
        alt=""
        aria-hidden="true"
        draggable={false}
        className="size-4 shrink-0 object-contain"
      />
    );
  }
  if (item.emoji) {
    return (
      <span aria-hidden="true" className="shrink-0 text-sm leading-none">
        {item.emoji}
      </span>
    );
  }
  return (
    <Music2
      aria-hidden="true"
      className="size-3.5 shrink-0 text-muted-foreground"
    />
  );
}

export function SoundboardTile({
  clientId,
  entry,
  disabledReason,
  isTriggering,
  isFavorite,
  favoriteDisabled,
  favoriteSlotNumber,
  boundShortcutTrigger,
  onTrigger,
  onAudition,
  onToggleFavorite,
}: SoundboardTileProps) {
  const { t } = useTranslation();
  const isDisabled = disabledReason !== null || isTriggering;

  let favoriteSlotTitle: string | undefined;
  if (favoriteSlotNumber !== null) {
    favoriteSlotTitle = boundShortcutTrigger
      ? t("soundboard.popover.favoriteSlotBoundTooltip", {
          defaultValue: "Favorite slot #{{slot}} ({{shortcut}})",
          slot: favoriteSlotNumber,
          shortcut: boundShortcutTrigger,
        })
      : t("soundboard.popover.favoriteSlotUnboundTooltip", {
          defaultValue:
            "Favorite slot #{{slot}} — bind a global hotkey in Keyboard Shortcuts settings",
          slot: favoriteSlotNumber,
        });
  }

  let tooltipText = disabledReason ?? entry.displayName;
  if (!disabledReason && favoriteSlotTitle) {
    tooltipText = `${entry.displayName} — ${favoriteSlotTitle}`;
  }

  let favoriteSlotBadge: ReactNode = null;
  if (favoriteSlotNumber !== null) {
    const slotBadgeClass = boundShortcutTrigger
      ? "bg-primary/15 text-primary"
      : "bg-background/70 text-muted-foreground";
    favoriteSlotBadge = (
      <span
        data-slot="soundboard-favorite-slot-badge"
        data-slot-number={favoriteSlotNumber}
        data-bound-shortcut={boundShortcutTrigger ?? undefined}
        className={cn(
          "inline-flex shrink-0 items-center rounded px-1 py-0.5 text-[10px] font-semibold tabular-nums leading-none",
          slotBadgeClass,
        )}
      >
        #{favoriteSlotNumber}
      </span>
    );
  }

  const playAria = t("soundboard.popover.playSoundAria", {
    defaultValue: "Play {{name}}",
    name: entry.displayName,
  });

  const favoriteAria = isFavorite
    ? t("soundboard.popover.unfavoriteAria", {
        defaultValue: "Remove {{name}} from favorites",
        name: entry.displayName,
      })
    : t("soundboard.popover.favoriteAria", {
        defaultValue: "Favorite {{name}}",
        name: entry.displayName,
      });

  const playButton = (
    <Button
      type="button"
      variant="ghost"
      size="inline"
      disabled={isDisabled}
      aria-label={playAria}
      data-slot="soundboard-trigger-tile"
      data-tooltip={tooltipText}
      className="relative flex h-full w-full items-center justify-center rounded-lg px-2 text-xs font-medium hover:bg-transparent"
      onClick={() => onTrigger(entry)}
    >
      <span
        data-slot="soundboard-tile-resting-content"
        className="flex min-w-0 max-w-full items-center justify-center gap-1.5 transition-opacity duration-150 group-hover/tile:opacity-20 group-focus-within/tile:opacity-20"
      >
        {favoriteSlotBadge}
        {renderSoundIcon(clientId, entry.sound.item)}
        <span className="min-w-0 truncate">{entry.displayName}</span>
        {entry.sound.item.has_encrypted_file ? (
          <Lock
            data-slot="soundboard-tile-encrypted-indicator"
            className="size-3 shrink-0 text-muted-foreground"
            aria-label={t("soundboard.packs.encryptedBadge", {
              defaultValue: "Encrypted",
            })}
          />
        ) : null}
      </span>

      <span
        aria-hidden="true"
        data-slot="soundboard-tile-play-overlay"
        className="pointer-events-none absolute inset-0 flex items-center justify-center text-foreground opacity-0 transition-opacity duration-150 group-hover/tile:opacity-100 group-focus-within/tile:opacity-100"
      >
        {isDisabled ? (
          <Lock className="size-3.5 text-muted-foreground" />
        ) : (
          <Play className="size-4 fill-current" />
        )}
      </span>
    </Button>
  );

  return (
    <div
      data-slot="soundboard-tile"
      className="group/tile relative h-[42px] overflow-hidden rounded-lg border border-border/50 bg-muted/50 transition-colors hover:border-border hover:bg-accent/60 focus-within:border-border focus-within:bg-accent/60"
    >
      <SimpleTooltip side="bottom" content={tooltipText}>
        <span
          tabIndex={isDisabled ? 0 : undefined}
          role={isDisabled ? "group" : undefined}
          aria-label={isDisabled ? playAria : undefined}
          aria-disabled={isDisabled || undefined}
          className="block h-full w-full"
        >
          {playButton}
        </span>
      </SimpleTooltip>

      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        data-slot="soundboard-audition-button"
        aria-label={t("soundboard.popover.auditionAria", {
          defaultValue: "Preview {{name}}",
          name: entry.displayName,
        })}
        title={t("soundboard.popover.auditionTooltip", {
          defaultValue: "Preview locally",
        })}
        className="pointer-events-none absolute left-1 top-1/2 z-10 -translate-y-1/2 text-muted-foreground opacity-0 transition-opacity duration-150 hover:bg-background/60 hover:text-foreground group-hover/tile:pointer-events-auto group-hover/tile:opacity-100 group-focus-within/tile:pointer-events-auto group-focus-within/tile:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100"
        onClick={() => onAudition(entry)}
      >
        <AudioLines className="size-3.5" aria-hidden="true" />
      </Button>

      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        data-slot="soundboard-favorite-button"
        disabled={favoriteDisabled}
        aria-label={favoriteAria}
        title={favoriteAria}
        className="pointer-events-none absolute right-1 top-1/2 z-10 -translate-y-1/2 opacity-0 transition-opacity duration-150 hover:bg-background/60 group-hover/tile:pointer-events-auto group-hover/tile:opacity-100 group-focus-within/tile:pointer-events-auto group-focus-within/tile:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100"
        onClick={() => onToggleFavorite(entry)}
      >
        <Star
          className={cn(
            "size-3.5",
            isFavorite
              ? "fill-amber-400 text-amber-400"
              : "text-muted-foreground hover:text-foreground",
          )}
          aria-hidden="true"
        />
      </Button>
    </div>
  );
}
