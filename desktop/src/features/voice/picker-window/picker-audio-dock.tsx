import { Check, ChevronDown, ChevronUp, Volume2, VolumeX } from "lucide-react";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import {
  buildAudioMenuEntries,
  type AudioMenuEntry,
  type PickerAudioOption,
  type PickerStatePayload,
  type PickerStrings,
  type PickerVideoCard,
} from "./picker-api";

interface HintChipModel {
  label: string;
  targetAudioKey: string;
  emphasized: boolean;
}

interface PickerAudioDockProps {
  state: PickerStatePayload | null;
  selectedCard: PickerVideoCard | null;
  selectedAudioKey: string;
  audioTouchedByUser: boolean;
  selectedWindowHadAudioOnSelect: boolean;
  menuOpen: boolean;
  strings: PickerStrings;
  containerRef: RefObject<HTMLDivElement | null>;
  triggerRef: RefObject<HTMLButtonElement | null>;
  onToggleMute: () => void;
  onOpenMenu: () => void;
  onCloseMenu: (returnFocus: boolean) => void;
  onSelectAudio: (key: string) => void;
}

function getAvailableAudioOption(
  state: PickerStatePayload | null,
  key: string,
): PickerAudioOption | null {
  if (!state || !key || key === "none") return null;
  return state.audioOptions.find((opt) => opt.key === key && opt.available) ?? null;
}

function resolveTriggerPresentation(
  state: PickerStatePayload | null,
  selectedCard: PickerVideoCard | null,
  selectedAudioKey: string,
  strings: PickerStrings,
): { label: string; icon: string | null; isMatched: boolean } {
  if (!state || !state.audioSupported || selectedAudioKey === "none") {
    return { label: strings.videoOnly, icon: null, isMatched: false };
  }
  if (selectedAudioKey === "system") {
    return {
      label: `${strings.systemAudio} (${strings.systemAudioDetail})`,
      icon: null,
      isMatched: false,
    };
  }
  const opt = getAvailableAudioOption(state, selectedAudioKey);
  if (!opt) {
    return { label: strings.videoOnly, icon: null, isMatched: false };
  }
  const matchedKey = selectedCard && selectedCard.kind === "window"
    ? selectedCard.matchedAudioKey
    : null;
  return {
    label: opt.label,
    icon: opt.appIconDataUrl,
    isMatched: Boolean(matchedKey && matchedKey === opt.key),
  };
}

function resolveHintChip(
  state: PickerStatePayload | null,
  selectedCard: PickerVideoCard | null,
  selectedAudioKey: string,
  audioTouchedByUser: boolean,
  selectedWindowHadAudioOnSelect: boolean,
  strings: PickerStrings,
): HintChipModel | null {
  if (
    !state
    || !state.audioSupported
    || state.phase === "starting"
    || !selectedCard
    || selectedAudioKey !== "none"
    || audioTouchedByUser
  ) {
    return null;
  }

  const hasSystemAudio = Boolean(getAvailableAudioOption(state, "system"));

  if (selectedCard.kind === "screen" && hasSystemAudio) {
    return {
      label: strings.includeSystemAudio,
      targetAudioKey: "system",
      emphasized: false,
    };
  }

  if (
    selectedCard.kind === "window"
    && selectedCard.matchedAudioKey
    && !selectedWindowHadAudioOnSelect
    && Boolean(getAvailableAudioOption(state, selectedCard.matchedAudioKey))
  ) {
    return {
      label: strings.soundDetectedInclude,
      targetAudioKey: selectedCard.matchedAudioKey,
      emphasized: true,
    };
  }

  if (
    selectedCard.kind === "window"
    && !selectedCard.matchedAudioKey
    && state.hasLoadedAudio
    && hasSystemAudio
  ) {
    return {
      label: strings.noSoundDetected,
      targetAudioKey: "system",
      emphasized: false,
    };
  }

  return null;
}

export function PickerAudioDock({
  state,
  selectedCard,
  selectedAudioKey,
  audioTouchedByUser,
  selectedWindowHadAudioOnSelect,
  menuOpen,
  strings,
  containerRef,
  triggerRef,
  onToggleMute,
  onOpenMenu,
  onCloseMenu,
  onSelectAudio,
}: PickerAudioDockProps) {
  const listboxRef = useRef<HTMLDivElement | null>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [activeIndex, setActiveIndex] = useState(0);

  const audioSupported = state ? state.audioSupported : true;
  const isAudioLoading = Boolean(state && !state.hasLoadedAudio && state.audioOptions.length === 0);
  const isStarting = state?.phase === "starting";
  const controlsDisabled = !state || !audioSupported || isStarting || isAudioLoading;
  const audioEnabled = audioSupported && !isAudioLoading && selectedAudioKey !== "none";

  const entries = useMemo<AudioMenuEntry[]>(
    () => buildAudioMenuEntries(state, selectedCard, strings),
    [selectedCard, state, strings],
  );
  const entriesRef = useRef<AudioMenuEntry[]>(entries);
  entriesRef.current = entries;
  const selectedAudioKeyRef = useRef(selectedAudioKey);
  selectedAudioKeyRef.current = selectedAudioKey;

  const clampedActiveIndex = entries.length > 0
    ? Math.min(activeIndex, entries.length - 1)
    : 0;

  useEffect(() => {
    if (!menuOpen) return;
    const currentIndex = entriesRef.current.findIndex(
      (entry) => entry.key === selectedAudioKeyRef.current,
    );
    setActiveIndex(currentIndex >= 0 ? currentIndex : 0);
    listboxRef.current?.focus();
  }, [menuOpen]);

  useEffect(() => {
    if (!menuOpen) return;
    const node = optionRefs.current[clampedActiveIndex];
    if (node && typeof node.scrollIntoView === "function") {
      node.scrollIntoView({ block: "nearest" });
    }
  }, [clampedActiveIndex, menuOpen]);

  const trigger = resolveTriggerPresentation(state, selectedCard, selectedAudioKey, strings);
  const hintChip = resolveHintChip(
    state,
    selectedCard,
    selectedAudioKey,
    audioTouchedByUser,
    selectedWindowHadAudioOnSelect,
    strings,
  );
  const muteTooltip = audioEnabled ? strings.muteAudioTooltip : strings.unmuteAudioTooltip;
  const activeOptionId = menuOpen && entries[clampedActiveIndex]
    ? `picker-audio-opt-${clampedActiveIndex}`
    : undefined;
  const firstAppIndex = entries.findIndex((entry) => entry.group === "apps");

  const handleTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (controlsDisabled) return;
    if (
      event.key === "ArrowUp"
      || event.key === "ArrowDown"
      || event.key === "Enter"
      || event.key === " "
    ) {
      event.preventDefault();
      if (!menuOpen) {
        onOpenMenu();
      }
    }
  };

  const handleListboxKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!menuOpen) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((prev) => Math.min(Math.max(0, entries.length - 1), prev + 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((prev) => Math.max(0, prev - 1));
    } else if (event.key === "Home") {
      event.preventDefault();
      setActiveIndex(0);
    } else if (event.key === "End") {
      event.preventDefault();
      setActiveIndex(Math.max(0, entries.length - 1));
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      const chosen = entries[clampedActiveIndex];
      if (chosen) {
        onSelectAudio(chosen.key);
      }
      onCloseMenu(true);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      event.nativeEvent.stopImmediatePropagation();
      onCloseMenu(true);
    } else if (event.key === "Tab") {
      onCloseMenu(false);
    }
  };

  return (
    <div
      data-slot="picker-audio-dock"
      className="flex flex-wrap items-center gap-2.5 border-t border-border/70 bg-muted/20 px-6 py-3"
    >
      <Button
        type="button"
        variant="outline"
        size="icon-sm"
        data-slot="audio-mute-btn"
        aria-pressed={audioEnabled}
        aria-label={muteTooltip}
        title={muteTooltip}
        disabled={controlsDisabled}
        onClick={onToggleMute}
      >
        {audioEnabled ? (
          <Volume2 aria-hidden="true" className="h-4 w-4 text-primary" />
        ) : (
          <VolumeX aria-hidden="true" className="h-4 w-4 text-muted-foreground" />
        )}
      </Button>

      <div ref={containerRef} className="relative min-w-0 flex-1 max-w-80">
        {isAudioLoading && (
          <Skeleton
            data-slot="audio-loading-skeleton"
            className="h-8 w-full rounded-md"
          />
        )}
        {!isAudioLoading && (
          <Button
            ref={triggerRef}
            type="button"
            variant="outline"
            size="sm"
            role="combobox"
            data-slot="audio-combobox"
            aria-label={strings.audioLabel}
            aria-expanded={menuOpen}
            aria-haspopup="listbox"
            aria-controls="picker-audio-listbox"
            aria-activedescendant={activeOptionId}
            disabled={controlsDisabled}
            className="h-8 w-full justify-between gap-2 px-2.5 font-normal animate-in fade-in-0 duration-150 motion-reduce:animate-none"
            onClick={(event) => {
              event.stopPropagation();
              if (menuOpen) {
                onCloseMenu(false);
              } else {
                onOpenMenu();
              }
            }}
            onKeyDown={handleTriggerKeyDown}
          >
            <span className="flex min-w-0 items-center gap-2">
              {trigger.icon && (
                <img
                  src={trigger.icon}
                  alt=""
                  draggable={false}
                  className="h-4 w-4 shrink-0 rounded-xs object-contain"
                />
              )}
              <span data-slot="audio-trigger-label" className="truncate text-xs text-foreground">
                {trigger.label}
              </span>
              {trigger.isMatched && (
                <Badge
                  variant="secondary"
                  data-slot="audio-matched-badge"
                  className="h-4 shrink-0 rounded-sm px-1.5 py-0 text-[10px] font-medium"
                >
                  {strings.matchedBadge}
                </Badge>
              )}
            </span>
            {menuOpen ? (
              <ChevronUp aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            ) : (
              <ChevronDown aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            )}
          </Button>
        )}

        {menuOpen && (
          <div
            ref={listboxRef}
            id="picker-audio-listbox"
            role="listbox"
            tabIndex={-1}
            aria-label={strings.audioLabel}
            className="absolute bottom-full left-0 right-0 z-20 mb-2 max-h-60 overflow-y-auto rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg outline-none animate-in fade-in-0 slide-in-from-bottom-1 duration-150 motion-reduce:animate-none"
            onKeyDown={handleListboxKeyDown}
          >
            {entries.map((entry, index) => {
              const isSelected = entry.key === selectedAudioKey;
              const isActive = index === clampedActiveIndex;
              return (
                <div key={entry.key}>
                  {index === firstAppIndex && (
                    <div className="px-2.5 pb-1 pt-2 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                      {strings.audioGroupApps}
                    </div>
                  )}
                  <Button
                    ref={(node) => {
                      optionRefs.current[index] = node;
                    }}
                    type="button"
                    variant="ghost"
                    size="sm"
                    role="option"
                    id={`picker-audio-opt-${index}`}
                    tabIndex={-1}
                    aria-selected={isSelected}
                    data-slot="audio-option"
                    data-audio-key={entry.key}
                    className={cn(
                      "h-auto w-full justify-start gap-2 rounded-md px-2.5 py-1.5 text-left font-normal",
                      isActive && "bg-accent text-accent-foreground",
                    )}
                    onMouseEnter={() => setActiveIndex(index)}
                    onClick={(event) => {
                      event.stopPropagation();
                      onSelectAudio(entry.key);
                      onCloseMenu(true);
                    }}
                  >
                    {entry.icon && (
                      <img
                        src={entry.icon}
                        alt=""
                        draggable={false}
                        className="h-4 w-4 shrink-0 rounded-xs object-contain"
                      />
                    )}
                    <span className="min-w-0 flex-1">
                      <span data-slot="audio-option-title" className="block truncate text-xs font-medium text-foreground">
                        {entry.label}
                      </span>
                      {entry.detail && (
                        <span className="block truncate text-[11px] text-muted-foreground">
                          {entry.detail}
                        </span>
                      )}
                    </span>
                    {entry.isMatched && (
                      <Badge
                        variant="secondary"
                        className="h-4 shrink-0 rounded-sm px-1.5 py-0 text-[10px] font-medium"
                      >
                        {strings.matchedBadge}
                      </Badge>
                    )}
                    {isSelected && (
                      <Check aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-primary" />
                    )}
                  </Button>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {hintChip && (
        <Button
          type="button"
          size="xs"
          variant={hintChip.emphasized ? "secondary" : "outline"}
          data-slot="audio-hint-chip"
          className={cn(
            "shrink-0 rounded-full px-2.5",
            hintChip.emphasized && "border border-primary/40 text-primary",
          )}
          onClick={() => onSelectAudio(hintChip.targetAudioKey)}
        >
          {hintChip.label}
        </Button>
      )}

      {!audioSupported && (
        <span
          data-slot="audio-unavailable-note"
          className="text-xs text-muted-foreground"
        >
          {state?.audioUnavailableReason ?? strings.audioUnavailableDefault}
        </span>
      )}
    </div>
  );
}
