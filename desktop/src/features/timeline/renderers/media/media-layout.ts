import type { CSSProperties } from "react";

export const MAX_MEDIA_WIDTH = 400;
export const MAX_MEDIA_HEIGHT = 360;

const FALLBACK_MEDIA_BOX = {
  w: MAX_MEDIA_WIDTH,
  h: Math.round(MAX_MEDIA_WIDTH * 9 / 16),
};

export function computeConstrainedSize(
  naturalWidth: number,
  naturalHeight: number,
): { w: number; h: number } {
  const boundedWidth = Math.min(MAX_MEDIA_WIDTH, naturalWidth);
  const aspect = naturalWidth / naturalHeight;
  let renderWidth = boundedWidth;
  let renderHeight = Math.round(renderWidth / aspect);
  if (renderHeight > MAX_MEDIA_HEIGHT) {
    renderHeight = MAX_MEDIA_HEIGHT;
    renderWidth = Math.round(renderHeight * aspect);
  }
  return { w: Math.max(1, renderWidth), h: Math.max(1, renderHeight) };
}

export function getInitialMediaBox(
  intrinsicWidth: number | null | undefined,
  intrinsicHeight: number | null | undefined,
): { w: number; h: number } {
  if (intrinsicWidth && intrinsicHeight && intrinsicWidth > 0 && intrinsicHeight > 0) {
    return computeConstrainedSize(intrinsicWidth, intrinsicHeight);
  }
  return FALLBACK_MEDIA_BOX;
}

export function getMediaFrameStyle(box: { w: number; h: number }): CSSProperties {
  return {
    width: `${box.w}px`,
    maxWidth: "100%",
    aspectRatio: `${box.w} / ${box.h}`,
  };
}

export function getIntrinsicMediaFrameStyle(box: { w: number; h: number }): CSSProperties {
  return {
    display: "inline-block",
    height: `${box.h}px`,
    maxWidth: `min(100%, ${box.w}px)`,
    verticalAlign: "top",
  };
}
