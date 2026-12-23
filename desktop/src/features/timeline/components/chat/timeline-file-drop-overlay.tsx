import { Upload } from "lucide-react";
import { useTranslation } from "react-i18next";

export function TimelineFileDropOverlay() {
  const { t } = useTranslation();

  return (
    <div className="pointer-events-none absolute inset-0 z-40 flex items-center justify-center bg-background/55 p-6 backdrop-blur-[2px]">
      <div className="flex h-full w-full items-center justify-center rounded-lg border-2 border-dashed border-primary/70 bg-primary/5 shadow-inner">
        <div className="flex max-w-sm flex-col items-center gap-3 rounded-md border border-primary/25 bg-popover/95 px-6 py-5 text-center text-popover-foreground shadow-2xl">
          <div className="flex h-11 w-11 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-md">
            <Upload className="h-5 w-5" aria-hidden="true" />
          </div>
          <div className="space-y-1">
            <p className="text-sm font-semibold">
              {t("timeline.composer.attachments.dropOverlayTitle", { defaultValue: "Drop your files here to upload" })}
            </p>
            <p className="text-xs text-muted-foreground">
              {t("timeline.composer.attachments.dropOverlayDescription", { defaultValue: "They'll be added to the composer for review." })}
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
