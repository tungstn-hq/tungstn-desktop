import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { StatusPanel, type StatusPanelProps } from "@/components/ui/status-panel";
import { useClientStore } from "@/stores/client-store";

export function SessionRestoreNotice({
  layout = "banner",
}: {
  layout?: StatusPanelProps["layout"];
} = {}) {
  const { t } = useTranslation();
  const needsRetry = useClientStore((state) => state.restoreNeedsRetry);
  const restoring = useClientStore((state) => state.isRestoring);
  const restore = useClientStore((state) => state.restoreSessions);
  if (!needsRetry) return null;

  return (
    <StatusPanel
      variant="warning"
      layout={layout}
      action={<Button size="sm" variant="outline" disabled={restoring} onClick={() => void restore()}>
        {t("common.actions.retry", { defaultValue: "Retry" })}
      </Button>}
    >
      {t("auth.restore.unavailable", {
        defaultValue: "Tungstn couldn’t restore all saved accounts. Check that your profile folder is accessible, then retry.",
      })}
    </StatusPanel>
  );
}
