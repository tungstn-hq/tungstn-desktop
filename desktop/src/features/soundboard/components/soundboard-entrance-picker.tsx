import { useCallback, useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { Command } from "cmdk";
import { Check, ChevronDown, Loader2, Lock, Music2, Play, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { SimpleTooltip } from "@/components/ui/tooltip";
import type {
  SoundboardEntranceRef,
  SoundboardItem,
  SoundboardPack,
} from "@/core/types";
import { cn } from "@/lib/utils";
import { scopedEmoticonUrl } from "@/shared/media-thumbnail-cache-url";
import {
  soundboardAudioEngine,
  soundboardDecodedCacheKey,
} from "../audio/soundboard-audio-engine";
import {
  soundboardMasterVolumeToScalar,
  useSoundboardAudioPreferenceStore,
} from "../state/soundboard-audio-preferences";

export interface EntranceSoundOption {
  key: string;
  ref: SoundboardEntranceRef;
  pack: SoundboardPack;
  item: SoundboardItem;
  displayName: string;
  packLabel: string;
}

export interface CollectEligibleEntranceOptionsParams {
  /** Target voice room ID for room-scoped entrance selection, or `null` for account default. */
  roomId: string | null;
  allowExternalSounds?: boolean;
  roomPacks?: readonly SoundboardPack[];
  parentSpacePacks?: readonly SoundboardPack[];
  personalPacks?: readonly SoundboardPack[];
  subscribedPacks?: readonly SoundboardPack[];
  builtinPacks?: readonly SoundboardPack[];
}

export function entranceRefKey(ref: SoundboardEntranceRef): string {
  return `${ref.room_id}\0${ref.pack_key}\0${ref.shortcode}`;
}

export function collectEligibleEntranceOptions(
  params: CollectEligibleEntranceOptionsParams,
): EntranceSoundOption[] {
  const {
    roomId,
    allowExternalSounds = true,
    roomPacks = [],
    parentSpacePacks = [],
    personalPacks = [],
    subscribedPacks = [],
    builtinPacks = [],
  } = params;

  const localAllowedMxcs = new Set<string>();
  for (const pack of roomPacks) {
    for (const sound of pack.sounds) {
      localAllowedMxcs.add(sound.url);
    }
  }
  for (const pack of parentSpacePacks) {
    for (const sound of pack.sounds) {
      if (!sound.has_encrypted_file) {
        localAllowedMxcs.add(sound.url);
      }
    }
  }

  const orderedPacks: readonly SoundboardPack[] =
    roomId === null
      ? [...personalPacks, ...subscribedPacks, ...builtinPacks]
      : [
          ...roomPacks,
          ...parentSpacePacks,
          ...personalPacks,
          ...subscribedPacks,
          ...builtinPacks,
        ];

  const seen = new Set<string>();
  const options: EntranceSoundOption[] = [];

  for (const pack of orderedPacks) {
    const packLabel = pack.display_name?.trim() || pack.pack_key;
    for (const item of pack.sounds) {
      // Strict-E2EE clips are strictly room-only: never offer them as a global account default
      // or outside their owning room.
      if (item.has_encrypted_file && (roomId === null || pack.room_id !== roomId)) {
        continue;
      }
      if (roomId !== null && !allowExternalSounds) {
        const isRoomOrSpace =
          pack.scope === "room"
          || pack.scope === "parent_space"
          || localAllowedMxcs.has(item.url);
        if (!isRoomOrSpace) {
          continue;
        }
      }
      const ref: SoundboardEntranceRef = {
        room_id: pack.room_id,
        pack_key: pack.pack_key,
        shortcode: item.shortcode,
      };
      const key = entranceRefKey(ref);
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      options.push({
        key,
        ref,
        pack,
        item,
        displayName: item.body?.trim() || item.shortcode,
        packLabel,
      });
    }
  }

  return options;
}

function renderEntranceIcon(clientId: string, item: SoundboardItem): ReactNode {
  const imgSrc = scopedEmoticonUrl(clientId, item.emoji_url);
  if (imgSrc) {
    return (
      <img
        src={imgSrc}
        alt=""
        aria-hidden="true"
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
  return <Music2 aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />;
}

export interface SoundboardEntrancePickerProps {
  id?: string;
  ariaDescribedBy?: string;
  clientId: string;
  /** Owning room ID when picking a room override; null for global account default. */
  roomId?: string | null;
  value: SoundboardEntranceRef | null;
  options: readonly EntranceSoundOption[];
  emptyOptionLabel: string;
  disabled?: boolean;
  saving?: boolean;
  ariaLabel: string;
  dataSlot?: string;
  showClearButton?: boolean;
  onChange: (next: SoundboardEntranceRef | null) => Promise<void> | void;
}

export function SoundboardEntrancePicker({
  id,
  ariaDescribedBy,
  clientId,
  roomId = null,
  value,
  options,
  emptyOptionLabel,
  disabled = false,
  saving = false,
  ariaLabel,
  dataSlot = "soundboard-entrance-picker",
  showClearButton = true,
  onChange,
}: SoundboardEntrancePickerProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const masterVolume = useSoundboardAudioPreferenceStore(
    (state) => state.masterVolume,
  );

  useEffect(() => () => soundboardAudioEngine.stopPreview(), []);

  const selectedKey = value ? entranceRefKey(value) : null;
  const selectedOption = useMemo(
    () =>
      selectedKey
        ? (options.find((option) => option.key === selectedKey) ?? null)
        : null,
    [options, selectedKey],
  );

  const previewBlocked =
    !selectedOption
    || (selectedOption.item.has_encrypted_file
      && (roomId === null || selectedOption.pack.room_id !== roomId));

  const handlePreview = useCallback(() => {
    if (!selectedOption || previewBlocked) {
      return;
    }
    const scalar = soundboardMasterVolumeToScalar(masterVolume);
    const previewVolume = scalar > 0 ? scalar : 0.7;
    const effectiveRoomId = roomId ?? selectedOption.pack.room_id;
    void soundboardAudioEngine
      .previewSound({
        cacheKey: soundboardDecodedCacheKey(
          clientId,
          selectedOption.item.url,
          selectedOption.item.sha256,
          effectiveRoomId,
        ),
        source: {
          accountId: clientId,
          mxc: selectedOption.item.url,
          sha256: selectedOption.item.sha256,
          roomId: effectiveRoomId,
        },
        volume: selectedOption.item.volume,
        previewVolume,
      })
      .catch((error) => {
        console.warn("[soundboard-entrance-picker] Preview failed", { error });
        toast.error(error instanceof Error ? error.message : String(error));
      });
  }, [clientId, masterVolume, previewBlocked, roomId, selectedOption]);

  const handleSelect = useCallback(
    (next: SoundboardEntranceRef | null) => {
      setOpen(false);
      soundboardAudioEngine.stopPreview();
      void onChange(next);
    },
    [onChange],
  );

  let triggerLabel = emptyOptionLabel;
  if (selectedOption) {
    triggerLabel = `${selectedOption.displayName} (${selectedOption.packLabel})`;
  } else if (value) {
    triggerLabel = t("soundboard.entrance.unavailableSelection", {
      defaultValue: "{{shortcode}} (unavailable)",
      shortcode: value.shortcode,
    });
  }

  const isDisabled = disabled || saving;

  return (
    <div data-slot={dataSlot} className="flex min-w-0 items-center gap-2">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button
            id={id}
            type="button"
            variant="outline"
            role="combobox"
            aria-expanded={open}
            aria-label={ariaLabel}
            aria-describedby={ariaDescribedBy}
            title={triggerLabel}
            disabled={isDisabled}
            data-slot="soundboard-entrance-combobox"
            className="h-9 min-w-0 flex-1 justify-between gap-2 border-input bg-input/30 px-3 text-sm font-normal shadow-none hover:bg-input/40"
          >
            <span className="flex min-w-0 items-center gap-2 truncate">
              {selectedOption ? renderEntranceIcon(clientId, selectedOption.item) : null}
              <span className="truncate">{triggerLabel}</span>
            </span>
            {saving ? (
              <Loader2 className="size-4 shrink-0 animate-spin text-muted-foreground" aria-hidden="true" />
            ) : (
              <ChevronDown className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            )}
          </Button>
        </PopoverTrigger>
        <PopoverContent
          align="start"
          className="w-(--radix-popover-trigger-width) min-w-[16rem] p-0"
        >
          <Command className="overflow-hidden rounded-xl bg-popover">
            <Command.Input
              className="h-9 w-full border-b border-border bg-transparent px-3 text-xs outline-none placeholder:text-muted-foreground"
              placeholder={t("soundboard.entrance.searchPlaceholder", {
                defaultValue: "Search sounds…",
              })}
            />
            <Command.List className="max-h-64 overflow-y-auto p-1">
              <Command.Empty className="px-3 py-6 text-center text-xs text-muted-foreground">
                {t("soundboard.entrance.noMatchingSounds", {
                  defaultValue: "No eligible sounds found.",
                })}
              </Command.Empty>
              <Command.Item
                value={emptyOptionLabel}
                onSelect={() => handleSelect(null)}
                className="flex cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-xs text-foreground outline-none data-[selected=true]:bg-accent data-[selected=true]:text-accent-foreground"
              >
                <Check
                  className={cn(
                    "size-3.5 shrink-0",
                    value === null ? "opacity-100" : "opacity-0",
                  )}
                  aria-hidden="true"
                />
                <span className="truncate font-medium">{emptyOptionLabel}</span>
              </Command.Item>
              {options.map((option) => {
                const isSelected = option.key === selectedKey;
                return (
                  <Command.Item
                    key={option.key}
                    value={`${option.displayName} ${option.item.shortcode} ${option.packLabel} ${option.item.emoji ?? ""}`}
                    onSelect={() => handleSelect(option.ref)}
                    className="flex cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-xs text-foreground outline-none data-[selected=true]:bg-accent data-[selected=true]:text-accent-foreground"
                  >
                    <Check
                      className={cn(
                        "size-3.5 shrink-0",
                        isSelected ? "opacity-100" : "opacity-0",
                      )}
                      aria-hidden="true"
                    />
                    {renderEntranceIcon(clientId, option.item)}
                    <span className="min-w-0 flex-1 truncate">
                      {option.displayName}
                    </span>
                    {option.item.has_encrypted_file ? (
                      <Lock
                        className="size-3 shrink-0 text-muted-foreground"
                        aria-hidden="true"
                      />
                    ) : null}
                    <span className="max-w-28 shrink-0 truncate text-[11px] text-muted-foreground">
                      {option.packLabel}
                    </span>
                  </Command.Item>
                );
              })}
            </Command.List>
          </Command>
        </PopoverContent>
      </Popover>

      <SimpleTooltip
        content={
          selectedOption
            ? t("soundboard.entrance.previewTooltip", {
                defaultValue: "Preview entrance sound",
              })
            : t("soundboard.entrance.previewDisabledTooltip", {
                defaultValue: "Select a sound to preview",
              })
        }
      >
        <span className="inline-flex shrink-0">
          <Button
            type="button"
            variant="outline"
            disabled={isDisabled || previewBlocked}
            data-slot="soundboard-entrance-preview-button"
            aria-label={t("soundboard.entrance.previewAria", {
              defaultValue: "Preview selected entrance sound",
            })}
            className="shrink-0 sm:w-28"
            onClick={handlePreview}
          >
            <Play className="size-4" aria-hidden="true" />
            {t("soundboard.entrance.preview", { defaultValue: "Preview" })}
          </Button>
        </span>
      </SimpleTooltip>

      {showClearButton && value !== null ? (
        <Button
          type="button"
          size="icon"
          variant="ghost"
          disabled={isDisabled}
          data-slot="soundboard-entrance-clear-button"
          aria-label={t("soundboard.entrance.clearAria", {
            defaultValue: "Clear entrance sound",
          })}
          className="shrink-0"
          onClick={() => handleSelect(null)}
        >
          <X className="size-4" aria-hidden="true" />
        </Button>
      ) : null}
    </div>
  );
}
