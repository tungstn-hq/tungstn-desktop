import { useState, type KeyboardEvent, type MouseEvent, type PointerEvent } from "react";
import { ChevronDown, Volume, Volume1, Volume2, VolumeX } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Slider } from "@/components/ui/slider";
import { SimpleTooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

export interface StreamAudioControlsProps {
  muted: boolean;
  volumePercent: number;
  inline?: boolean;
  avoidStageControlOverlay?: boolean;
  hasStageMediaError?: boolean;
  onPopoverOpenChange?: (open: boolean) => void;
  onToggleMute: () => void;
  onVolumeChange: (volumePercent: number) => void;
}

function renderStreamAudioIcon(muted: boolean, volumePercent: number) {
  if (muted) {
    return <VolumeX className="h-4 w-4" aria-hidden="true" />;
  }
  if (volumePercent === 0) {
    return <Volume className="h-4 w-4" aria-hidden="true" />;
  }
  if (volumePercent < 50) {
    return <Volume1 className="h-4 w-4" aria-hidden="true" />;
  }
  return <Volume2 className="h-4 w-4" aria-hidden="true" />;
}

function stopClickPropagation(event: MouseEvent<HTMLElement>) {
  event.stopPropagation();
}

function stopPointerPropagation(event: PointerEvent<HTMLElement>) {
  event.stopPropagation();
}

function stopKeyPropagation(event: KeyboardEvent<HTMLElement>) {
  event.stopPropagation();
}

export function StreamAudioControls({
  muted,
  volumePercent,
  inline = false,
  avoidStageControlOverlay = false,
  hasStageMediaError = false,
  onPopoverOpenChange,
  onToggleMute,
  onVolumeChange,
}: StreamAudioControlsProps) {
  const { t } = useTranslation();
  const [volumeOpen, setVolumeOpen] = useState(false);

  const handleVolumeOpenChange = (open: boolean) => {
    setVolumeOpen(open);
    onPopoverOpenChange?.(open);
  };

  const muteTooltip = muted
    ? t("voice.participants.actions.unmuteStream", { defaultValue: "Unmute stream" })
    : t("voice.participants.actions.muteStream", { defaultValue: "Mute stream" });
  const adjustVolumeLabel = t("voice.participants.actions.adjustStreamVolume", {
    defaultValue: "Adjust stream volume",
  });
  const streamVolumeLabel = t("voice.participants.streamVolume", {
    defaultValue: "Stream volume",
  });
  const buttonVariant = muted ? "secondary" : "ghost";
  let bottomOffsetClass = "bottom-3";
  if (avoidStageControlOverlay) {
    bottomOffsetClass = hasStageMediaError ? "bottom-34" : "bottom-22";
  }

  return (
    <div
      data-slot="stream-audio-controls"
      data-volume-popover-open={volumeOpen}
      onClick={stopClickPropagation}
      onPointerDown={inline ? stopPointerPropagation : undefined}
      onKeyDown={stopKeyPropagation}
      className={inline
        ? "relative z-10 inline-flex items-center"
        : cn(
          "pointer-events-none absolute left-1/2 z-10 -translate-x-1/2",
          bottomOffsetClass,
          "translate-y-1 opacity-0 transition-all duration-200",
          "group-hover/tile:pointer-events-auto group-hover/tile:translate-y-0 group-hover/tile:opacity-100",
          "group-focus-within/tile:pointer-events-auto group-focus-within/tile:translate-y-0 group-focus-within/tile:opacity-100",
          volumeOpen && "pointer-events-auto translate-y-0 opacity-100",
        )}
    >
      <div
        className={cn(
          "bg-card/95 text-card-foreground flex items-center rounded-full border border-border shadow-lg backdrop-blur-sm",
          inline ? "p-0.5" : "p-1",
        )}
      >
        <div className="flex items-center gap-px overflow-hidden rounded-full">
          <SimpleTooltip content={muteTooltip}>
            <Button
              type="button"
              variant={buttonVariant}
              size="icon"
              onClick={(event) => {
                event.stopPropagation();
                onToggleMute();
              }}
              onKeyDown={stopKeyPropagation}
              aria-label={muteTooltip}
              aria-pressed={muted}
              className={cn(
                "rounded-r-none focus-visible:ring-inset",
                inline ? "h-7 w-7" : "h-9 w-9",
              )}
            >
              {renderStreamAudioIcon(muted, volumePercent)}
            </Button>
          </SimpleTooltip>
          <Popover modal={false} open={volumeOpen} onOpenChange={handleVolumeOpenChange}>
            <PopoverTrigger asChild>
              <Button
                type="button"
                variant={buttonVariant}
                size="icon"
                onClick={stopClickPropagation}
                onKeyDown={stopKeyPropagation}
                aria-label={adjustVolumeLabel}
                aria-expanded={volumeOpen}
                className={cn(
                  "shrink-0 rounded-l-none rounded-r-full focus-visible:ring-inset",
                  inline ? "h-7 w-5" : "h-9 w-6",
                )}
              >
                <ChevronDown
                  className={cn(
                    "h-3.5 w-3.5 transition-transform",
                    volumeOpen && "rotate-180",
                  )}
                  aria-hidden="true"
                />
              </Button>
            </PopoverTrigger>
            <PopoverContent
              side="top"
              align="center"
              sideOffset={8}
              collisionPadding={8}
              onClick={stopClickPropagation}
              onPointerDown={stopPointerPropagation}
              onKeyDown={stopKeyPropagation}
              className="w-auto rounded-xl border border-border bg-popover p-2.5 text-popover-foreground shadow-xl"
            >
              <div className="flex flex-col items-center gap-2">
                <span className="text-[11px] font-medium tabular-nums text-muted-foreground">
                  {volumePercent}%
                </span>
                <div className="flex h-28 items-center justify-center py-0.5">
                  <Slider
                    orientation="vertical"
                    size="lg"
                    aria-label={streamVolumeLabel}
                    min={0}
                    max={100}
                    step={1}
                    value={[volumePercent]}
                    thumbClassName="opacity-100"
                    onValueChange={(values) => {
                      const nextVolume = values[0];
                      if (nextVolume !== undefined) onVolumeChange(nextVolume);
                    }}
                  />
                </div>
              </div>
            </PopoverContent>
          </Popover>
        </div>
      </div>
    </div>
  );
}
