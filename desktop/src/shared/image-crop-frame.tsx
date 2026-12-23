import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type SyntheticEvent,
} from "react";
import { cn } from "@/lib/utils";
import type { ImageCrop, ImageCropRect } from "@/shared/image-encoding";
import { resolveImageCropRect } from "@/shared/image-encoding";

interface ImageSize {
  width: number;
  height: number;
}

interface DragState {
  pointerId: number;
  startClientX: number;
  startClientY: number;
  startCropX: number;
  startCropY: number;
  cropWidth: number;
  cropHeight: number;
  frameWidth: number;
  frameHeight: number;
  maxX: number;
  maxY: number;
  zoom: number;
}

export interface ImageCropFrameState {
  cropEnabled: boolean;
  cropRect: ImageCropRect | null;
  imageSize: ImageSize | null;
}

interface ImageCropFrameProps {
  "aria-label": string;
  aspectRatio: number;
  children?: ReactNode | ((state: ImageCropFrameState) => ReactNode);
  className?: string;
  crop: ImageCrop | null;
  disabled?: boolean;
  imageClassName?: string;
  imageSrc: string | null;
  onCropChange: (crop: ImageCrop) => void;
  onImageError?: () => void;
  onImageSizeChange?: (imageSize: ImageSize | null) => void;
  placeholder: ReactNode;
}

export function ImageCropFrame({
  "aria-label": ariaLabel,
  aspectRatio,
  children,
  className,
  crop,
  disabled = false,
  imageClassName,
  imageSrc,
  onCropChange,
  onImageError,
  onImageSizeChange,
  placeholder,
}: ImageCropFrameProps) {
  const frameRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<DragState | null>(null);
  const onImageSizeChangeRef = useRef(onImageSizeChange);
  const [imageSize, setImageSize] = useState<ImageSize | null>(null);

  useEffect(() => {
    onImageSizeChangeRef.current = onImageSizeChange;
  }, [onImageSizeChange]);

  useEffect(() => {
    dragRef.current = null;
    setImageSize(null);
    onImageSizeChangeRef.current?.(null);
  }, [imageSrc]);

  let cropRect: ImageCropRect | null = null;
  if (crop && imageSize) {
    cropRect = resolveImageCropRect(imageSize.width, imageSize.height, {
      aspectRatio,
      crop,
    });
  }

  const cropEnabled = Boolean(crop && imageSize && cropRect && !disabled);
  let resolvedImageClassName = "h-full w-full object-cover object-top";
  let imageStyle: CSSProperties | undefined;
  if (cropRect && imageSize) {
    resolvedImageClassName = "absolute max-w-none";
    imageStyle = cropPreviewStyle(imageSize, cropRect);
  }

  const handleImageLoad = (event: SyntheticEvent<HTMLImageElement>) => {
    const nextImageSize = {
      width: event.currentTarget.naturalWidth,
      height: event.currentTarget.naturalHeight,
    };
    setImageSize(nextImageSize);
    onImageSizeChangeRef.current?.(nextImageSize);
  };

  const handleImageError = () => {
    setImageSize(null);
    onImageSizeChangeRef.current?.(null);
    onImageError?.();
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!cropEnabled || !imageSize || !cropRect || event.button !== 0) return;
    const bounds = frameRef.current?.getBoundingClientRect();
    if (!bounds || bounds.width <= 0 || bounds.height <= 0) return;

    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = {
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      startCropX: cropRect.x,
      startCropY: cropRect.y,
      cropWidth: cropRect.width,
      cropHeight: cropRect.height,
      frameWidth: bounds.width,
      frameHeight: bounds.height,
      maxX: Math.max(0, imageSize.width - cropRect.width),
      maxY: Math.max(0, imageSize.height - cropRect.height),
      zoom: crop?.zoom ?? 1,
    };
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;

    event.preventDefault();
    const deltaX = ((event.clientX - drag.startClientX) * drag.cropWidth) / drag.frameWidth;
    const deltaY = ((event.clientY - drag.startClientY) * drag.cropHeight) / drag.frameHeight;
    const nextCropX = clamp(drag.startCropX - deltaX, 0, drag.maxX);
    const nextCropY = clamp(drag.startCropY - deltaY, 0, drag.maxY);

    let positionX = crop?.positionX ?? 0.5;
    let positionY = crop?.positionY ?? 0.5;
    if (drag.maxX > 0) positionX = nextCropX / drag.maxX;
    if (drag.maxY > 0) positionY = nextCropY / drag.maxY;

    onCropChange({ positionX, positionY, zoom: drag.zoom });
  };

  const handlePointerEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.pointerId !== event.pointerId) return;
    dragRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const state: ImageCropFrameState = { cropEnabled, cropRect, imageSize };

  return (
    <div
      ref={frameRef}
      className={cn(
        "relative overflow-hidden bg-background text-left",
        cropEnabled && "touch-none cursor-grab active:cursor-grabbing",
        className,
      )}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerEnd}
      onPointerCancel={handlePointerEnd}
      aria-label={ariaLabel}
    >
      {imageSrc ? (
        <img
          src={imageSrc}
          alt=""
          draggable={false}
          className={cn("pointer-events-none select-none", resolvedImageClassName, imageClassName)}
          style={imageStyle}
          onLoad={handleImageLoad}
          onError={handleImageError}
        />
      ) : (
        placeholder
      )}
      {typeof children === "function" ? children(state) : children}
    </div>
  );
}

function cropPreviewStyle(imageSize: ImageSize, cropRect: ImageCropRect): CSSProperties {
  return {
    height: `${(imageSize.height / cropRect.height) * 100}%`,
    left: `${-(cropRect.x / cropRect.width) * 100}%`,
    top: `${-(cropRect.y / cropRect.height) * 100}%`,
    width: `${(imageSize.width / cropRect.width) * 100}%`,
  };
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}
