export interface ImageCrop {
  positionX: number;
  positionY: number;
  zoom: number;
}

export interface ImageCropRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function resolveImageCropRect(
  width: number,
  height: number,
  {
    aspectRatio,
    crop,
  }: {
    aspectRatio?: number;
    crop?: ImageCrop;
  } = {},
): ImageCropRect {
  if (!aspectRatio || width <= 0 || height <= 0) {
    return { x: 0, y: 0, width, height };
  }

  const zoom = Math.max(1, crop?.zoom ?? 1);
  const sourceRatio = width / height;
  let baseWidth = width;
  let baseHeight = height;

  if (sourceRatio > aspectRatio) {
    baseWidth = height * aspectRatio;
  } else {
    baseHeight = width / aspectRatio;
  }

  const cropWidth = baseWidth / zoom;
  const cropHeight = baseHeight / zoom;
  const maxX = Math.max(0, width - cropWidth);
  const maxY = Math.max(0, height - cropHeight);

  return {
    x: maxX * clamp01(crop?.positionX ?? 0.5),
    y: maxY * clamp01(crop?.positionY ?? 0),
    width: cropWidth,
    height: cropHeight,
  };
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}
