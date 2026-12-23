import type { CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { restartToUpdate, useDesktopUpdateStatus } from "@/core/platform/desktop-updates";
import { useVoiceStore } from "@/features/voice";

export function RestartUpdateButton({ className }: { className?: string }) {
  const { t } = useTranslation();
  const { phase } = useDesktopUpdateStatus();
  if (phase !== "ready" && phase !== "installing") return null;
  return (
    <Button size="sm" className={className} style={{ WebkitAppRegion: "no-drag" } as CSSProperties}
      disabled={phase === "installing"} onClick={() => {
        const voice = useVoiceStore.getState().joinState;
        void restartToUpdate({
          call: voice.status === "loading" || voice.status === "success",
          share: voice.status === "success" && (voice.data.isScreenSharing || voice.data.isScreenSharingPending),
        });
      }}>
      {t("updater.restart", { defaultValue: "Restart to update" })}
    </Button>
  );
}
