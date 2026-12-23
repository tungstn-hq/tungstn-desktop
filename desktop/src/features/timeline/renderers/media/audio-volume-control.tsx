import { type MouseEvent } from "react";
import { useTranslation } from "react-i18next";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Slider } from "@/components/ui/slider";
import { Volume1, Volume2, VolumeX } from "lucide-react";
import { MediaActionButton } from "./media-action-button";
import { SimpleTooltip } from "@/components/ui/tooltip";

export function AudioVolumeControl({
  effectiveVolume,
  onOpenChange,
  onTriggerClick,
  onVolumeChange,
  sliderDataAttributes,
  triggerDataAttributes,
  volumeOpen,
}: {
  effectiveVolume: number;
  onOpenChange: (open: boolean) => void;
  onTriggerClick: (event: MouseEvent<HTMLButtonElement>) => void;
  onVolumeChange: (values: number[]) => void;
  sliderDataAttributes?: Record<string, string>;
  triggerDataAttributes?: Record<string, string>;
  volumeOpen: boolean;
}) {
  const { t } = useTranslation();
  const volumePercent = Math.round(effectiveVolume * 100);
  const volumeLabel = effectiveVolume <= 0
    ? t("timeline.media.audio.unmute", { defaultValue: "Unmute audio" })
    : t("timeline.media.audio.mute", { defaultValue: "Mute audio" });
  const VolumeIcon = effectiveVolume <= 0
    ? VolumeX
    : effectiveVolume < 0.5
      ? Volume1
      : Volume2;

  return (
    <Popover open={volumeOpen} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <SimpleTooltip content={volumeLabel}>
          <MediaActionButton
            aria-label={volumeLabel}
            aria-pressed={effectiveVolume <= 0}
            data-audio-volume-trigger="true"
            onClick={onTriggerClick}
            {...triggerDataAttributes}
          >
            <VolumeIcon className="h-4 w-4" aria-hidden="true" />
          </MediaActionButton>
        </SimpleTooltip>
      </PopoverTrigger>
      <PopoverContent
        align="center"
        className="w-7 rounded-full border-0 bg-background/95 p-1 shadow-none"
        side="top"
        sideOffset={6}
      >
        <div className="flex h-28 items-center justify-center">
          <Slider
            aria-label={t("timeline.media.audio.volume", { defaultValue: "Volume" })}
            aria-valuetext={`${volumePercent}%`}
            className="h-24"
            data-audio-volume-slider="true"
            max={1}
            min={0}
            orientation="vertical"
            step={0.01}
            value={[effectiveVolume]}
            onValueChange={onVolumeChange}
            {...sliderDataAttributes}
          />
        </div>
      </PopoverContent>
    </Popover>
  );
}
