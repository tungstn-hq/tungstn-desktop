import { openUploadPicker } from "@/core/platform/upload-files";
import {
  Image,
  Move,
  RotateCcw,
  Trash2,
  Upload,
} from "lucide-react";
import { useRef } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Slider } from "@/components/ui/slider";
import { cn } from "@/lib/utils";
import { ImageCropFrame } from "@/shared/image-crop-frame";
import type { ImageCrop } from "@/shared/image-encoding";
import { SettingsFieldRow } from "@/shared/settings-shell";
import {
  SPACE_BANNER_ASPECT_CLASS,
  SPACE_BANNER_ASPECT_RATIO,
  SPACE_BANNER_DEFAULT_CROP,
  SPACE_BANNER_MAX_ZOOM,
  SPACE_BANNER_MIN_ZOOM,
} from "@/shared/space-banner";

export function SpaceBannerCropField({
  bannerFile,
  bannerSrc,
  canRemove,
  crop,
  disabled,
  heroColor,
  markedForRemoval,
  onCropChange,
  onPickerError,
  onRemove,
  onSelectFile,
  pickerKey,
}: {
  bannerFile: File | null;
  bannerSrc: string | null;
  canRemove: boolean;
  crop: ImageCrop;
  disabled: boolean;
  heroColor: string;
  markedForRemoval: boolean;
  onCropChange: (crop: ImageCrop) => void;
  onPickerError?: (message: string) => void;
  onRemove: () => void;
  onSelectFile: (file: File | null) => void;
  pickerKey?: string;
}) {
  const { t } = useTranslation();
  const inputRef = useRef<HTMLInputElement>(null);

  const updateZoom = (zoom: number) => {
    onCropChange({
      ...crop,
      zoom: clamp(zoom, SPACE_BANNER_MIN_ZOOM, SPACE_BANNER_MAX_ZOOM),
    });
  };

  const bannerPlaceholder = (
    <div
      className="flex h-full w-full items-center justify-center"
      style={{
        background: `linear-gradient(140deg, ${heroColor} 0%, color-mix(in srgb, ${heroColor} 45%, black) 100%)`,
      }}
    >
      <Image className="h-8 w-8 text-white/80" />
    </div>
  );

  let bannerStatus = "";
  if (bannerFile) {
    bannerStatus = t("spaceSettings.general.banner.selected", {
      defaultValue: "Selected: {{name}}",
      name: bannerFile.name,
    });
  } else if (markedForRemoval) {
    bannerStatus = t("spaceSettings.general.banner.markedForRemoval", {
      defaultValue: "Banner will be removed.",
    });
  }

  return (
    <SettingsFieldRow className="space-y-2">
      <div className="flex items-center justify-between gap-3">
        <label className="text-sm font-medium text-foreground">
          {t("spaceSettings.general.fields.banner", { defaultValue: "Banner" })}
        </label>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={onRemove}
          disabled={disabled || !canRemove}
        >
          <Trash2 className="h-4 w-4" />
          {t("spaceSettings.general.banner.remove", { defaultValue: "Remove" })}
        </Button>
      </div>

      <input
        ref={inputRef}
        key={pickerKey}
        type="file"
        onClick={(event) => {
          openUploadPicker(
            event,
            "avatar",
            files => onSelectFile(files[0] ?? null),
            message => onPickerError?.(message),
          );
        }}
        accept="image/jpeg,image/png,image/gif,image/webp"
        className="hidden"
        onChange={(event) => {
          onSelectFile(event.target.files?.[0] ?? null);
          event.currentTarget.value = "";
        }}
      />

      <ImageCropFrame
        aria-label={t("spaceSettings.general.fields.banner", { defaultValue: "Banner" })}
        aspectRatio={SPACE_BANNER_ASPECT_RATIO}
        crop={bannerFile ? crop : null}
        disabled={disabled}
        imageSrc={bannerSrc}
        onCropChange={onCropChange}
        placeholder={bannerPlaceholder}
        className={cn(
          "group relative w-full overflow-hidden rounded-2xl border border-border/70 bg-background text-left",
          SPACE_BANNER_ASPECT_CLASS,
          disabled && "opacity-70",
          bannerFile && !disabled && "touch-none cursor-grab active:cursor-grabbing",
        )}
      >
        <div className="absolute inset-0 bg-black/0 transition-none group-hover:bg-black/20" />
        {bannerFile && (
          <div
            className="pointer-events-none absolute right-3 top-3 rounded-md bg-black/60 p-1.5 text-white/90 shadow-sm"
            aria-hidden
          >
            <Move className="h-4 w-4" />
          </div>
        )}
        <div
          className="absolute bottom-3 left-3 flex flex-wrap items-center gap-2"
          onPointerDown={(event) => event.stopPropagation()}
        >
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => inputRef.current?.click()}
            disabled={disabled}
            className="bg-card text-card-foreground shadow-lg shadow-sm"
          >
            <Upload className="h-3.5 w-3.5" />
            {t("spaceSettings.general.banner.clickToChange", { defaultValue: "Change banner" })}
          </Button>
          {bannerFile && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => onCropChange({ ...SPACE_BANNER_DEFAULT_CROP })}
              disabled={disabled}
              className="bg-card text-card-foreground shadow-lg shadow-sm"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              {t("common.actions.reset", { defaultValue: "Reset" })}
            </Button>
          )}
        </div>
      </ImageCropFrame>

      {bannerFile && (
        <div className="flex items-center gap-3 rounded-lg border border-border/70 bg-background/40 px-3 py-2">
          <span className="shrink-0 whitespace-nowrap text-xs font-medium text-muted-foreground">Zoom</span>
          <Slider
            className="min-w-0 w-auto flex-1"
            size="lg"
            min={SPACE_BANNER_MIN_ZOOM}
            max={SPACE_BANNER_MAX_ZOOM}
            step={0.01}
            value={[crop.zoom]}
            disabled={disabled}
            onValueChange={([value]) => updateZoom(value ?? SPACE_BANNER_MIN_ZOOM)}
          />
          <span className="w-12 shrink-0 whitespace-nowrap text-right text-xs tabular-nums text-muted-foreground">
            {crop.zoom.toFixed(2)}x
          </span>
        </div>
      )}

      {(bannerFile || markedForRemoval) && (
        <p className="text-xs text-muted-foreground">
          {bannerStatus}
        </p>
      )}
    </SettingsFieldRow>
  );
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}
