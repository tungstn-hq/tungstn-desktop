import type { ImageCrop } from "./image-encoding";

export const SPACE_BANNER_ASPECT_RATIO = 5 / 2;
export const SPACE_BANNER_ASPECT_CLASS = "aspect-[5/2]";
export const SPACE_BANNER_DEFAULT_CROP = {
  positionX: 0.5,
  positionY: 0,
  zoom: 1,
} satisfies ImageCrop;
export const SPACE_BANNER_MIN_ZOOM = 1;
export const SPACE_BANNER_MAX_ZOOM = 3;
