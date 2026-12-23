import { useCallback, useEffect, useState } from "react";
import { dataTransferHasFiles, filesFromDataTransfer } from "../file-drop";

export function useTimelineFileDrop({
  enabled,
  onFilesDropped,
  acceptsTarget,
}: {
  enabled: boolean;
  acceptsTarget?: (target: EventTarget | null) => boolean;
  onFilesDropped: (files: File[]) => void;
}): boolean {
  const [fileDragActive, setFileDragActive] = useState(false);
  const clearTimelineFileDrag = useCallback(() => {
    setFileDragActive(false);
  }, []);

  useEffect(() => {
    if (!enabled) {
      clearTimelineFileDrag();
      return undefined;
    }

    const handleWindowFileDrag = (event: DragEvent) => {
      if (!dataTransferHasFiles(event.dataTransfer)) return;
      event.preventDefault();
      if (acceptsTarget && !acceptsTarget(event.target)) { clearTimelineFileDrag(); return; }
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
      setFileDragActive(true);
    };

    const handleWindowDragLeave = (event: DragEvent) => {
      if (!dataTransferHasFiles(event.dataTransfer)) return;
      if (event.relatedTarget === null) clearTimelineFileDrag();
    };

    const handleWindowDrop = (event: DragEvent) => {
      if (!dataTransferHasFiles(event.dataTransfer)) return;
      event.preventDefault();
      clearTimelineFileDrag();

      if (acceptsTarget && !acceptsTarget(event.target)) return;
      const files = filesFromDataTransfer(event.dataTransfer);
      if (files.length > 0) onFilesDropped(files);
    };

    window.addEventListener("dragenter", handleWindowFileDrag);
    window.addEventListener("dragover", handleWindowFileDrag);
    window.addEventListener("dragleave", handleWindowDragLeave);
    window.addEventListener("dragend", clearTimelineFileDrag);
    window.addEventListener("drop", handleWindowDrop);
    return () => {
      window.removeEventListener("dragenter", handleWindowFileDrag);
      window.removeEventListener("dragover", handleWindowFileDrag);
      window.removeEventListener("dragleave", handleWindowDragLeave);
      window.removeEventListener("dragend", clearTimelineFileDrag);
      window.removeEventListener("drop", handleWindowDrop);
    };
  }, [acceptsTarget, clearTimelineFileDrag, enabled, onFilesDropped]);

  return fileDragActive;
}
