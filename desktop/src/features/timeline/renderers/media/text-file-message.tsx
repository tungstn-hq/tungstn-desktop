import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { highlightCode } from "../../rich-text/highlight";
import { CodeBlock } from "../text/code-block";
import {
  MediaDownloadActions,
  MediaDownloadErrorNotice,
  MediaDownloadProgressBar,
} from "./media-download-actions";
import { formatFileSize } from "./media-format";
import type { TextFilePreview } from "./text-file-preview";
import type { MediaDownloadController } from "./use-media-download";

export function TextFileMessage({
  filename,
  size,
  language,
  preview,
  download,
}: {
  filename: string;
  size: number | null;
  language: string;
  preview: TextFilePreview;
  download: MediaDownloadController;
}) {
  const { t } = useTranslation();
  const code = useMemo(() => highlightCode(preview.text, language), [language, preview.text]);

  return (
    <div className="min-w-0 pt-1" data-text-file-preview="true">
      <CodeBlock
        code={code}
        filename={filename}
        sizeLabel={size === null ? undefined : formatFileSize(size)}
        actions={(
          <MediaDownloadActions
            download={download}
            filename={filename}
            size="icon-sm"
          />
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
