import type { DragEvent } from "react";
import { downloadKeyClientId } from "../../../../../electron/download-key";
import {
  canStartMediaDownloadDrag,
  startMediaDownloadDrag,
} from "@/core/platform/media-downloads";
import type { MediaDownloadController } from "./use-media-download";

const NON_DRAG_TARGET_SELECTOR = "input, textarea, select, [contenteditable='true'], [role='slider'], [data-slot='slider'], pre, code";

export interface MediaDownloadDragProps {
  "data-media-download-draggable"?: "true";
  draggable?: true;
  onDragStart?: (event: DragEvent<HTMLElement>) => void;
}

function isBlockedDragTarget(
  target: EventTarget | null,
  currentTarget: EventTarget,
): boolean {
  if (!(target instanceof Node)) return false;
  if (currentTarget instanceof Node && !currentTarget.contains(target)) {
    return true;
  }
  const element = target instanceof Element ? target : target.parentElement;
  return Boolean(element?.closest(NON_DRAG_TARGET_SELECTOR));
}

export function getMediaDownloadDragProps({
  clientId,
  download,
}: {
  clientId?: string | null;
  download?: MediaDownloadController | null;
}): MediaDownloadDragProps {
  const mediaKey = download?.mediaKey ?? null;
  if (
    !canStartMediaDownloadDrag()
    || !clientId
    || !download
    || download.unavailable
    || !download.downloadStatus.downloaded
    || !mediaKey
    || downloadKeyClientId(mediaKey) !== clientId
  ) {
    return {};
  }

  return {
    "data-media-download-draggable": "true",
    draggable: true,
    onDragStart: (event: DragEvent<HTMLElement>) => {
      if (isBlockedDragTarget(event.target, event.currentTarget)) {
        return;
      }
      event.preventDefault();
      startMediaDownloadDrag({ clientId, mediaKey });
    },
  };
}
