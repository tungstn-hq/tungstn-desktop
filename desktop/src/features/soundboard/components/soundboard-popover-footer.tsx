import { Square, Volume2, VolumeX } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Slider } from "@/components/ui/slider";

export interface SoundboardPopoverFooterProps {
  masterVolume: number;
  isMuted: boolean;
  onToggleMuted: () => void;
  onMasterVolumeChange: (volume: number) => void;
  onStopAll: () => void;
}

export function SoundboardPopoverFooter({
  masterVolume,
  isMuted,
  onToggleMuted,
  onMasterVolumeChange,
  onStopAll,
}: SoundboardPopoverFooterProps) {
  const { t } = useTranslation();

  return (
    <div className="flex items-center gap-2 border-t border-border/70 bg-muted/20 px-3 py-2">
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label={
          isMuted
            ? t("soundboard.popover.unmuteMaster", { defaultValue: "Unmute soundboard" })
            : t("soundboard.popover.muteMaster", { defaultValue: "Mute soundboard" })
        }
        onClick={onToggleMuted}
      >
        {isMuted || masterVolume <= 0 ? (
          <VolumeX className="size-4 text-muted-foreground" aria-hidden="true" />
        ) : (
          <Volume2 className="size-4" aria-hidden="true" />
        )}
      </Button>
      <Slider
        aria-label={t("soundboard.popover.masterVolumeAria", { defaultValue: "Soundboard volume" })}
        min={0}
        max={100}
        step={1}
        value={[isMuted ? 0 : masterVolume]}
        className="flex-1"
        thumbClassName="opacity-100"
        onValueChange={([value]) => {
          if (typeof value === "number") {
            if (isMuted && value > 0) onToggleMuted();
            onMasterVolumeChange(value);
          }
        }}
      />
      <span className="w-9 text-right text-xs tabular-nums text-muted-foreground">
        {isMuted ? 0 : masterVolume}%
      </span>
      <Button type="button" variant="destructive-ghost" size="xs" onClick={onStopAll}>
        <Square className="size-3" aria-hidden="true" />
        {t("soundboard.popover.stopAll", { defaultValue: "Stop All" })}
      </Button>
    </div>
  );
}
