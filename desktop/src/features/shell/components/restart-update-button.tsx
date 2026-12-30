import { ArrowDownToLine, Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { SimpleTooltip } from "@/components/ui/tooltip";
import { restartToUpdate, useDesktopUpdateStatus } from "@/core/platform/desktop-updates";
import { useVoiceStore } from "@/features/voice";
import { cn } from "@/lib/utils";

const BASE_CLASS_NAME =
  "rounded-full pl-2 pr-2.5 text-xs font-medium leading-none shadow-none [-webkit-app-region:no-drag]";

const INSTALLING_CLASS_NAME =
  "cursor-default text-muted-foreground hover:bg-secondary hover:text-muted-foreground";

export function RestartUpdateButton({
  className,
  fullLabel = false,
}: {
  className?: string;
  fullLabel?: boolean;
}) {
  const { t } = useTranslation();
  const { phase, version } = useDesktopUpdateStatus();

  if (phase !== "ready" && phase !== "installing") return null;

  const installing = phase === "installing";
  let pillLabel: string;
  if (installing) {
    pillLabel = t("updater.installingShort", { defaultValue: "Updating…" });
  } else if (fullLabel) {
    pillLabel = t("updater.restart", { defaultValue: "Restart to update" });
  } else {
    pillLabel = t("updater.updateShort", { defaultValue: "Update" });
  }

  let tooltipLabel: string;
  if (installing) {
    tooltipLabel = version
      ? t("updater.installing", { defaultValue: "Installing {{version}}…", version })
      : t("updater.installingGeneric", { defaultValue: "Installing update…" });
  } else {
    tooltipLabel = version
      ? t("updater.restartVersion", { defaultValue: "Restart to update to {{version}}", version })
      : t("updater.restart", { defaultValue: "Restart to update" });
  }

  function handleClick() {
    if (installing) return;
    const voice = useVoiceStore.getState().joinState;
    void restartToUpdate({
      call: voice.status === "loading" || voice.status === "success",
      share:
        voice.status === "success" &&
        (voice.data.isScreenSharing || voice.data.isScreenSharingPending),
    });
  }

  return (
    <SimpleTooltip content={tooltipLabel} side="bottom">
      <Button
        type="button"
        variant={installing ? "secondary" : "default"}
        size="xs"
        aria-label={tooltipLabel}
        aria-disabled={installing || undefined}
        aria-busy={installing || undefined}
        className={cn(
          BASE_CLASS_NAME,
          installing && INSTALLING_CLASS_NAME,
          className,
        )}
        onClick={handleClick}
      >
        {installing ? (
          <Loader2
            aria-hidden="true"
            className="size-3.5 animate-spin motion-reduce:animate-none"
          />
        ) : (
          <ArrowDownToLine aria-hidden="true" className="size-3.5" />
        )}
        <span>{pillLabel}</span>
      </Button>
    </SimpleTooltip>
  );
}
