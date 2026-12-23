import { RotateCcw } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Slider } from "@/components/ui/slider";
import { cn } from "@/lib/utils";
import type { PendingAvatarEdit } from "@/shared/avatar-image-service";
import { ImageCropFrame, type ImageCropFrameState } from "@/shared/image-crop-frame";
import type { ImageCrop } from "@/shared/image-encoding";

const DEFAULT_ASPECT_RATIO = 1;
const DEFAULT_MIN_ZOOM = 1;
const DEFAULT_MAX_ZOOM = 3;
const FALLBACK_DEFAULT_CROP: ImageCrop = {
  positionX: 0.5,
  positionY: 0.5,
  zoom: DEFAULT_MIN_ZOOM,
};

export interface ImageCropDialogProps {
  aspectRatio?: number;
  confirmLabel?: string;
  defaultCrop?: ImageCrop;
  description: string;
  dialogClassName?: string;
  file: File | null;
  frameClassName?: string;
  maxZoom?: number;
  minZoom?: number;
  onCancel: () => void;
  onConfirm: (edit: PendingAvatarEdit) => void;
  overlay?: ReactNode | ((state: ImageCropFrameState) => ReactNode);
  preview?: (state: { crop: ImageCrop; imageReady: boolean; imageSrc: string | null }) => ReactNode;
  title: string;
}

export function ImageCropDialog({
  aspectRatio = DEFAULT_ASPECT_RATIO,
  confirmLabel,
  defaultCrop = FALLBACK_DEFAULT_CROP,
  description,
  dialogClassName = "max-w-sm p-0",
  file,
  frameClassName = "mx-auto aspect-square size-64 max-w-full rounded-[28%] border border-border/70 shadow-sm",
  maxZoom = DEFAULT_MAX_ZOOM,
  minZoom = DEFAULT_MIN_ZOOM,
  onCancel,
  onConfirm,
  overlay,
  preview,
  title,
}: ImageCropDialogProps) {
  const { t } = useTranslation();
  const [crop, setCrop] = useState<ImageCrop>({ ...defaultCrop });
  const [imageReady, setImageReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const imageSrc = useObjectUrl(file);
  const open = file !== null;

  useEffect(() => {
    setCrop({ ...defaultCrop });
    setImageReady(false);
    setError(null);
  }, [defaultCrop.positionX, defaultCrop.positionY, defaultCrop.zoom, file]);

  const applyLabel = confirmLabel ?? t("common.actions.apply", { defaultValue: "Apply" });

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) onCancel();
  };

  const handleApply = () => {
    if (!file || !imageReady) return;
    onConfirm({ crop, file, name: file.name });
  };

  const updateZoom = (zoom: number) => {
    setCrop((current) => ({
      ...current,
      zoom: clamp(zoom, minZoom, maxZoom),
    }));
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className={dialogClassName}>
        <DialogHeader className="mb-0 pb-0 pl-6 pr-12 pt-6">
          <DialogTitle className="text-xl font-semibold">{title}</DialogTitle>
          <DialogDescription className="sr-only">{description}</DialogDescription>
        </DialogHeader>

        <div className="space-y-4 px-6 pb-5 pt-4">
          <ImageCropFrame
            aria-label={title}
            aspectRatio={aspectRatio}
            crop={crop}
            imageSrc={imageSrc}
            onCropChange={setCrop}
            onImageError={() => {
              setImageReady(false);
              setError(t("avatarCrop.errors.loadFailed", { defaultValue: "Couldn't load this image." }));
            }}
            onImageSizeChange={(imageSize) => setImageReady(Boolean(imageSize))}
            placeholder={<div className="h-full w-full bg-muted" />}
            className={cn("border border-border/70 shadow-sm", frameClassName)}
          >
            {overlay}
          </ImageCropFrame>

          {preview ? preview({ crop, imageReady, imageSrc }) : null}

          <div className="flex items-center gap-3 rounded-lg border border-border/70 bg-background/40 px-3 py-2">
            <span className="shrink-0 whitespace-nowrap text-xs font-medium text-muted-foreground">
              {t("avatarCrop.zoom", { defaultValue: "Zoom" })}
            </span>
            <Slider
              className="min-w-0 w-auto flex-1"
              size="lg"
              min={minZoom}
              max={maxZoom}
              step={0.01}
              value={[crop.zoom]}
              disabled={!imageReady}
              onValueChange={([value]) => updateZoom(value ?? minZoom)}
            />
            <span className="w-12 shrink-0 whitespace-nowrap text-right text-xs tabular-nums text-muted-foreground">
              {crop.zoom.toFixed(2)}x
            </span>
          </div>

          {error ? (
            <div className="rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive">
              {error}
            </div>
          ) : null}
        </div>

        <DialogFooter variant="separated">
          <Button
            type="button"
            variant="ghost"
            className="h-auto min-h-9 whitespace-normal sm:mr-auto"
            onClick={() => setCrop({ ...defaultCrop })}
            disabled={!imageReady}
          >
            <RotateCcw className="h-4 w-4" />
            {t("common.actions.reset", { defaultValue: "Reset" })}
          </Button>
          <Button
            type="button"
            variant="ghost"
            className="h-auto min-h-9 whitespace-normal"
            onClick={onCancel}
          >
            {t("common.actions.cancel", { defaultValue: "Cancel" })}
          </Button>
          <Button
            type="button"
            className="h-auto min-h-9 whitespace-normal"
            onClick={handleApply}
            disabled={!imageReady}
          >
            {applyLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function ImageEditPreview({
  "aria-label": ariaLabel,
  aspectRatio = DEFAULT_ASPECT_RATIO,
  children,
  className,
  edit,
}: {
  "aria-label": string;
  aspectRatio?: number;
  children?: ReactNode | ((state: ImageCropFrameState) => ReactNode);
  className?: string;
  edit: PendingAvatarEdit;
}) {
  const imageSrc = useObjectUrl(edit.file);
  return (
    <ImageCropFrame
      aria-label={ariaLabel}
      aspectRatio={aspectRatio}
      className={className}
      crop={edit.crop}
      disabled
      imageSrc={imageSrc}
      onCropChange={ignoreCropChange}
      placeholder={<div className="h-full w-full bg-muted" />}
    >
      {children}
    </ImageCropFrame>
  );
}

export function useObjectUrl(source: Blob | MediaSource | null): string | null {
  const [url, setUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!source) {
      setUrl(null);
      return undefined;
    }

    const nextUrl = URL.createObjectURL(source);
    setUrl(nextUrl);
    return () => URL.revokeObjectURL(nextUrl);
  }, [source]);

  return url;
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function ignoreCropChange(): void {}
