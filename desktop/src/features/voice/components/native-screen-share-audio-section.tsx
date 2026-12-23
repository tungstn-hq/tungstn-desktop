import {
  Check,
  ChevronDown,
  ChevronUp,
  RefreshCw,
  Volume2,
  VolumeX,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { useTranslation } from "react-i18next";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusPanel } from "@/components/ui/status-panel";
import { SimpleTooltip } from "@/components/ui/tooltip";
import type { VoipScreenAudioCandidate } from "@/core/types";
import { cn } from "@/lib/utils";
import type { ScreenShareDialogController } from "./screen-share-dialog-state";

interface NativeScreenShareAudioSectionProps {
  controller: ScreenShareDialogController;
}

interface RememberedAudioSelection {
  id: string;
  kind: VoipScreenAudioCandidate["kind"];
  label: string;
}

interface NativeAudioMenuEntry {
  key: string;
  label: string;
  detail: string | null;
  suggested: boolean;
  group: "base" | "apps";
  isVideoOnly: boolean;
}

function resolveRestoreCandidateId(
  available: readonly VoipScreenAudioCandidate[],
  remembered: RememberedAudioSelection | null,
): string | null {
  if (available.length === 0) return null;
  if (remembered) {
    const exact = available.find((candidate) => candidate.id === remembered.id);
    if (exact) return exact.id;
    const rotated = available.find(
      (candidate) =>
        candidate.kind === remembered.kind && candidate.label === remembered.label,
    );
    if (rotated) return rotated.id;
  }
  const suggested = available.find((candidate) => candidate.suggested);
  if (suggested) return suggested.id;
  return available[0]?.id ?? null;
}

function buildNativeAudioMenuEntries(
  available: readonly VoipScreenAudioCandidate[],
  videoOnlyLabel: string,
): NativeAudioMenuEntry[] {
  const entries: NativeAudioMenuEntry[] = [
    {
      key: "",
      label: videoOnlyLabel,
      detail: null,
      suggested: false,
      group: "base",
      isVideoOnly: true,
    },
  ];

  for (const candidate of available) {
    if (candidate.kind === "system_output") {
      entries.push({
        key: candidate.id,
        label: candidate.label,
        detail: candidate.detail,
        suggested: candidate.suggested,
        group: "base",
        isVideoOnly: false,
      });
    }
  }

  for (const candidate of available) {
    if (candidate.kind === "application") {
      entries.push({
        key: candidate.id,
        label: candidate.label,
        detail: candidate.detail,
        suggested: candidate.suggested,
        group: "apps",
        isVideoOnly: false,
      });
    }
  }

  return entries;
}

export function NativeScreenShareAudioSection({
  controller,
}: NativeScreenShareAudioSectionProps) {
  const { t } = useTranslation();
  const listboxId = useId();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const listboxRef = useRef<HTMLDivElement | null>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const lastActiveSelectionRef = useRef<RememberedAudioSelection | null>(null);
  const returnFocusOnCloseRef = useRef(true);

  const [menuOpen, setMenuOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);

  const audioTitle = t("voice.screenShare.audio.title", {
    defaultValue: "Audio",
  });
  const refreshLabel = t("voice.screenShare.audio.applicationStream.refresh", {
    defaultValue: "Refresh application audio streams",
  });
  const videoOnlyLabel = t("voice.screenShare.audio.modes.none.title", {
    defaultValue: "Video only",
  });
  const appsGroupLabel = t("voice.screenShare.picker.audioGroupApps", {
    defaultValue: "Applications",
  });
  const muteAudioLabel = t("voice.screenShare.picker.muteAudio", {
    defaultValue: "Mute share audio (M)",
  });
  const unmuteAudioLabel = t("voice.screenShare.picker.unmuteAudio", {
    defaultValue: "Include share audio (M)",
  });

  const availableCandidates = useMemo(
    () => controller.nativeAudioCandidates.filter((candidate) => candidate.available),
    [controller.nativeAudioCandidates],
  );

  const selected = useMemo(
    () =>
      availableCandidates.find(
        (candidate) => candidate.id === controller.nativeAudioSourceId,
      ) ?? null,
    [availableCandidates, controller.nativeAudioSourceId],
  );

  const selectedKey = selected ? selected.id : "";

  const unavailableReasons = useMemo(() => {
    const seen = new Set<string>();
    const reasons: string[] = [];
    for (const candidate of controller.nativeAudioCandidates) {
      if (candidate.available) continue;
      const reason = candidate.unavailable_reason?.trim();
      if (!reason || seen.has(reason)) continue;
      seen.add(reason);
      reasons.push(reason);
    }
    return reasons;
  }, [controller.nativeAudioCandidates]);

  const entries = useMemo(
    () => buildNativeAudioMenuEntries(availableCandidates, videoOnlyLabel),
    [availableCandidates, videoOnlyLabel],
  );

  const entriesRef = useRef(entries);
  entriesRef.current = entries;
  const selectedKeyRef = useRef(selectedKey);
  selectedKeyRef.current = selectedKey;

  useEffect(() => {
    if (selected) {
      lastActiveSelectionRef.current = {
        id: selected.id,
        kind: selected.kind,
        label: selected.label,
      };
    }
  }, [selected]);

  useEffect(() => {
    if (controller.isStarting && menuOpen) {
      returnFocusOnCloseRef.current = false;
      setMenuOpen(false);
    }
  }, [controller.isStarting, menuOpen]);

  const clampedActiveIndex =
    entries.length > 0 ? Math.min(activeIndex, entries.length - 1) : 0;

  useEffect(() => {
    if (!menuOpen) return;
    const currentIndex = entriesRef.current.findIndex(
      (entry) => entry.key === selectedKeyRef.current,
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

  const isInitialLoading =
    controller.isLoadingNativeAudio && !controller.hasLoadedNativeAudio;
  const controlsDisabled = isInitialLoading || controller.isStarting;
  const audioEnabled = !isInitialLoading && selected !== null;
  const muteDisabled = controlsDisabled || availableCandidates.length === 0;
  const muteLabel = audioEnabled ? muteAudioLabel : unmuteAudioLabel;
  const triggerLabel = selected ? selected.label : videoOnlyLabel;
  const firstAppIndex = entries.findIndex((entry) => entry.group === "apps");
  const activeOptionId =
    menuOpen && entries[clampedActiveIndex]
      ? `${listboxId}-opt-${clampedActiveIndex}`
      : undefined;

  const closeMenu = useCallback((returnFocus: boolean) => {
    returnFocusOnCloseRef.current = returnFocus;
    setMenuOpen(false);
    if (returnFocus) {
      triggerRef.current?.focus();
    }
  }, []);

  const handleMenuOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (nextOpen) {
        if (controlsDisabled) return;
        returnFocusOnCloseRef.current = true;
        setMenuOpen(true);
        if (controller.hasLoadedNativeAudio) {
          void controller.loadNativeAudioCandidates(undefined, true);
        }
        return;
      }
      setMenuOpen(false);
    },
    [
      controlsDisabled,
      controller.hasLoadedNativeAudio,
      controller.loadNativeAudioCandidates,
    ],
  );

  const handleSelectEntry = useCallback(
    (key: string) => {
      if (key) {
        const candidate = availableCandidates.find((item) => item.id === key);
        if (candidate) {
          lastActiveSelectionRef.current = {
            id: candidate.id,
            kind: candidate.kind,
            label: candidate.label,
          };
        }
      }
      controller.setNativeAudioSourceId(key);
    },
    [availableCandidates, controller],
  );

  const handleToggleMute = useCallback(() => {
    if (muteDisabled) return;
    if (selected) {
      lastActiveSelectionRef.current = {
        id: selected.id,
        kind: selected.kind,
        label: selected.label,
      };
      controller.setNativeAudioSourceId("");
      return;
    }
    const targetId = resolveRestoreCandidateId(
      availableCandidates,
      lastActiveSelectionRef.current,
    );
    if (targetId) {
      const target = availableCandidates.find((item) => item.id === targetId);
      if (target) {
        lastActiveSelectionRef.current = {
          id: target.id,
          kind: target.kind,
          label: target.label,
        };
      }
      controller.setNativeAudioSourceId(targetId);
    }
  }, [availableCandidates, controller, muteDisabled, selected]);

  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (menuOpen || muteDisabled) return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.key.toLowerCase() !== "m") return;
      const target = event.target as HTMLElement | null;
      if (
        target
        && (target.tagName === "INPUT"
          || target.tagName === "TEXTAREA"
          || target.isContentEditable)
      ) {
        return;
      }
      event.preventDefault();
      handleToggleMute();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleToggleMute, menuOpen, muteDisabled]);

  const handleTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (controlsDisabled) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!menuOpen) {
        handleMenuOpenChange(true);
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
        handleSelectEntry(chosen.key);
      }
      closeMenu(true);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeMenu(true);
    } else if (event.key === "Tab") {
      closeMenu(false);
    }
  };

  const showEmptyState =
    !controller.nativeAudioError
    && !controller.isLoadingNativeAudio
    && controller.hasLoadedNativeAudio
    && availableCandidates.length === 0;

  return (
    <div data-slot="native-audio-section" className="space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
          {audioTitle}
        </div>
        <SimpleTooltip content={refreshLabel}>
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            data-slot="native-audio-refresh-btn"
            disabled={controller.isLoadingNativeAudio || controller.isStarting}
            onClick={() => void controller.loadNativeAudioCandidates()}
            aria-label={refreshLabel}
          >
            <RefreshCw
              className={cn(
                "h-3.5 w-3.5",
                controller.isLoadingNativeAudio && "animate-spin",
              )}
              aria-hidden="true"
            />
          </Button>
        </SimpleTooltip>
      </div>

      <div data-slot="native-audio-dock" className="flex items-center gap-2">
        <Button
          type="button"
          variant="outline"
          size="icon-sm"
          data-slot="native-audio-mute-btn"
          aria-pressed={audioEnabled}
          aria-label={muteLabel}
          title={muteLabel}
          disabled={muteDisabled}
          className="shrink-0"
          onClick={handleToggleMute}
        >
          {audioEnabled ? (
            <Volume2 aria-hidden="true" className="h-4 w-4 text-primary" />
          ) : (
            <VolumeX aria-hidden="true" className="h-4 w-4 text-muted-foreground" />
          )}
        </Button>

        {isInitialLoading && (
          <Skeleton
            data-slot="native-audio-loading-skeleton"
            className="h-8 flex-1 rounded-md"
          />
        )}
        {!isInitialLoading && (
          <Popover open={menuOpen} onOpenChange={handleMenuOpenChange}>
            <PopoverTrigger asChild>
              <Button
                ref={triggerRef}
                type="button"
                variant="outline"
                size="sm"
                role="combobox"
                data-slot="native-audio-combobox"
                aria-label={audioTitle}
                aria-expanded={menuOpen}
                aria-haspopup="listbox"
                aria-controls={listboxId}
                aria-activedescendant={activeOptionId}
                disabled={controlsDisabled}
                className="h-8 min-w-0 flex-1 justify-between gap-2 px-2.5 font-normal animate-in fade-in-0 duration-150 motion-reduce:animate-none"
                onKeyDown={handleTriggerKeyDown}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <span
                    data-slot="native-audio-trigger-label"
                    className="truncate text-xs text-foreground"
                  >
                    {triggerLabel}
                  </span>
                  {selected?.suggested && (
                    <Badge
                      variant="secondary"
                      data-slot="native-audio-suggested-badge"
                      className="h-4 shrink-0 rounded-sm px-1.5 py-0 text-[10px] font-medium"
                    >
                      Suggested
                    </Badge>
                  )}
                </span>
                {menuOpen ? (
                  <ChevronUp
                    aria-hidden="true"
                    className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
                  />
                ) : (
                  <ChevronDown
                    aria-hidden="true"
                    className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
                  />
                )}
              </Button>
            </PopoverTrigger>
            <PopoverContent
              align="start"
              sideOffset={6}
              className="z-[60] w-(--radix-popover-trigger-width) min-w-60 rounded-lg p-0 shadow-lg"
              onPointerDownOutside={() => {
                returnFocusOnCloseRef.current = false;
              }}
              onOpenAutoFocus={(event) => {
                event.preventDefault();
                listboxRef.current?.focus();
              }}
              onCloseAutoFocus={(event) => {
                if (returnFocusOnCloseRef.current) {
                  event.preventDefault();
                  triggerRef.current?.focus();
                }
              }}
            >
              <div
                ref={listboxRef}
                id={listboxId}
                role="listbox"
                tabIndex={-1}
                aria-label={audioTitle}
                aria-activedescendant={activeOptionId}
                data-slot="native-audio-listbox"
                className="max-h-60 overflow-y-auto p-1 outline-none"
                onWheel={(event) => event.stopPropagation()}
                onTouchMove={(event) => event.stopPropagation()}
                onKeyDown={handleListboxKeyDown}
              >
                {entries.map((entry, index) => {
                  const isSelected = entry.key === selectedKey;
                  const isActive = index === clampedActiveIndex;
                  return (
                    <div key={entry.key || "video-only"}>
                      {index === firstAppIndex && (
                        <div
                          data-slot="native-audio-apps-header"
                          className="px-2.5 pb-1 pt-2 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground"
                        >
                          {appsGroupLabel}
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
                        id={`${listboxId}-opt-${index}`}
                        tabIndex={-1}
                        aria-selected={isSelected}
                        data-slot="native-audio-option"
                        data-audio-id={entry.key}
                        className={cn(
                          "h-auto w-full justify-start gap-2 rounded-md px-2.5 py-1.5 text-left font-normal",
                          isActive && "bg-accent text-accent-foreground",
                        )}
                        onMouseEnter={() => setActiveIndex(index)}
                        onClick={() => {
                          handleSelectEntry(entry.key);
                          closeMenu(true);
                        }}
                      >
                        {entry.isVideoOnly && (
                          <VolumeX
                            aria-hidden="true"
                            className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
                          />
                        )}
                        <span className="min-w-0 flex-1">
                          <span
                            data-slot="native-audio-option-title"
                            className="block truncate text-xs font-medium text-foreground"
                          >
                            {entry.label}
                          </span>
                          {entry.detail && (
                            <span
                              data-slot="native-audio-option-detail"
                              className="block truncate text-[11px] text-muted-foreground"
                            >
                              {entry.detail}
                            </span>
                          )}
                        </span>
                        {entry.suggested && (
                          <Badge
                            variant="secondary"
                            data-slot="native-audio-option-suggested"
                            className="h-4 shrink-0 rounded-sm px-1.5 py-0 text-[10px] font-medium"
                          >
                            Suggested
                          </Badge>
                        )}
                        {isSelected && (
                          <Check
                            aria-hidden="true"
                            className="h-3.5 w-3.5 shrink-0 text-primary"
                          />
                        )}
                      </Button>
                    </div>
                  );
                })}
              </div>
            </PopoverContent>
          </Popover>
        )}
      </div>

      {unavailableReasons.length > 0 && (
        <div className="space-y-1">
          {unavailableReasons.map((reason) => (
            <p
              key={reason}
              data-slot="native-audio-unavailable-note"
              className="text-xs text-muted-foreground"
            >
              {reason}
            </p>
          ))}
        </div>
      )}

      {controller.nativeAudioError && (
        <StatusPanel variant="warning" data-slot="native-audio-error">
          {controller.nativeAudioError} Video-only sharing remains available.
        </StatusPanel>
      )}

      {showEmptyState && (
        <StatusPanel data-slot="native-audio-empty">
          {t("voice.screenShare.audio.applicationStream.empty", {
            defaultValue: "No application audio streams found.",
          })}
        </StatusPanel>
      )}
    </div>
  );
}
