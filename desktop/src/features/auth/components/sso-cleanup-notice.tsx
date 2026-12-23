import { useTranslation } from "react-i18next";
import { StatusPanel } from "@/components/ui/status-panel";
import { Button } from "@/components/ui/button";
import { useClientStore } from "@/stores/client-store";

/** Retained outside the login dialog so cancelling cannot hide cleanup failure. */
export function SsoCleanupNotice() {
  const { t } = useTranslation();
  const failures = useClientStore((state) => state.ssoCleanupFailures);
  const dismiss = useClientStore((state) => state.dismissSsoCleanupFailure);
  return failures.map(({ user_id, device_id }) => (
    <StatusPanel key={`${user_id}:${device_id}`} variant="error" action={(
      <Button variant="outline" onClick={() => dismiss(user_id, device_id)}>
        {t("common.actions.dismiss", { defaultValue: "Dismiss" })}
      </Button>
    )}>
      {t("auth.sso.cleanupFailed", {
        defaultValue: "An unused sign-in session for {{userId}} could not be removed from the server. Open Security settings for that account, or another signed-in app, and remove session {{deviceId}}. This app did not save its sign-in credentials.",
        userId: user_id,
        deviceId: device_id,
      })}
    </StatusPanel>
  ));
}
