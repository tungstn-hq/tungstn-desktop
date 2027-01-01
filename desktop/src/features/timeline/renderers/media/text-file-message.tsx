import { GripVertical } from "lucide-react";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { highlightCode } from "../../rich-text/highlight";
import { CodeBlock } from "../text/code-block";
import {
  MediaDownloadActions,
  MediaDownloadErrorNotice,
  MediaDownloadProgressBar,
} from "./media-download-actions";
import { getMediaDownloadDragProps } from "./media-download-drag";
import { formatFileSize } from "./media-format";
import type { TextFilePreview } from "./text-file-preview";
import type { MediaDownloadController } from "./use-media-download";

export function TextFileMessage({
  clientId,
  filename,
  size,
  language,
  preview,
  download,
}: {
  clientId?: string | null;
  filename: string;
  size: number | null;
  language: string;
  preview: TextFilePreview;
  download: MediaDownloadController;
}) {
  const { t } = useTranslation();
  const code = useMemo(() => highlightCode(preview.text, language), [language, preview.text]);
  const dragProps = getMediaDownloadDragProps({ clientId, download });

  return (
    <div className="min-w-0 pt-1" data-text-file-preview="true">
      <CodeBlock
        code={code}
        filename={filename}
        sizeLabel={size === null ? undefined : formatFileSize(size)}
        actions={(
          <div
            className={dragProps.draggable
              ? "inline-flex cursor-grab items-center gap-1 select-none active:cursor-grabbing"
              : "inline-flex items-center gap-1"}
            data-text-file-drag-handle={dragProps.draggable ? "true" : undefined}
            {...dragProps}
          >
            {dragProps.draggable && (
              <span
                className="inline-flex h-7 w-5 items-center justify-center text-muted-foreground"
                aria-hidden="true"
              >
                <GripVertical className="h-3.5 w-3.5" />
              </span>
            )}
            <MediaDownloadActions
              clientId={clientId}
              copyFileDataAttributes={{ "data-text-file-copy-file": "true" }}
              download={download}
              filename={filename}
              size="icon-sm"
            />
          </div>
        )}
      />
      {download.showProgress && (
        <div className="pt-1">
          <MediaDownloadProgressBar download={download} />
        </div>
      )}
      {preview.truncated && (
        <p className="pt-1 text-xs text-muted-foreground">
          {t("timeline.media.file.previewTruncated", { defaultValue: "Preview truncated. Download the file to read it in full." })}
        </p>
      )}
      <MediaDownloadErrorNotice download={download} />
    </div>
  );
}
