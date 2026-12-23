import { useState } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { checkDesktopUpdate, isDesktopUpdateMode, setDesktopUpdateMode, useDesktopUpdateStatus } from "@/core/platform/desktop-updates";
import { getElectronApi } from "@/core/platform/electron-api";
import { settings, settingTargetId } from "@/features/settings/model/settings-registry";
import { SettingsControlRow } from "@/shared/settings-shell";

function installationGuidance(t: TFunction, guidance: ReturnType<typeof useDesktopUpdateStatus>["guidance"]) {
  switch (guidance) {
    case "development": return t("updater.dev", { defaultValue: "Automatic updates are disabled in development builds." });
    case "applications": return t("updater.move", { defaultValue: "Copy Tungstn to Applications or your personal Applications folder, then open that copy." });
    case "administrator": return t("updater.admin", { defaultValue: "Ask your administrator to update this installation." });
    case "packageManager": return t("updater.managed", { defaultValue: "Use your package manager to update Tungstn." });
    default: return t("updater.installer", { defaultValue: "Install the desktop package from Release Notes to receive automatic updates." });
  }
}

export function DesktopUpdateModeSetting() {
  const { t } = useTranslation();
  const { mode, phase, guidance } = useDesktopUpdateStatus();
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  async function changeMode(value: string) {
    if (!isDesktopUpdateMode(value) || value === mode) return;
    setSaving(true);
    setSaveFailed(false);
    try { await setDesktopUpdateMode(value); }
    catch { setSaveFailed(true); }
    finally { setSaving(false); }
  }
  function modeDescription() {
    if (phase === "unavailable") return installationGuidance(t, guidance);
    if (!mode) return undefined;
    switch (mode) {
      case "automatic": return t("updater.autoUpdateHint", { defaultValue: "Download updates in the background and install them when you quit, where supported." });
      case "download-only": return t("updater.downloadOnlyHint", { defaultValue: "Download updates in the background. Restart when you’re ready to install them." });
      case "manual": return t("updater.manualHint", { defaultValue: "Check for updates manually and choose when to install them." });
    }
  }
  if (!getElectronApi()?.updates) return null;
  return (
    <div>
      <SettingsControlRow htmlFor="desktop-update-mode" data-setting-id={settingTargetId(settings.general.updateBehavior)} tabIndex={-1}
        title={t("updater.modeLabel", { defaultValue: "Automatic update behavior" })} description={modeDescription()}>
        <Select value={mode ?? ""} onValueChange={value => { void changeMode(value); }} disabled={!mode || saving || phase === "installing"}>
          <SelectTrigger id="desktop-update-mode" aria-describedby={mode ? "desktop-update-mode-description" : undefined} className="w-full min-w-0">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="automatic">{t("updater.autoUpdate", { defaultValue: "Auto-update" })}</SelectItem>
            <SelectItem value="download-only">{t("updater.downloadOnly", { defaultValue: "Download only" })}</SelectItem>
            <SelectItem value="manual">{t("updater.manual", { defaultValue: "Disable automatic updates" })}</SelectItem>
          </SelectContent>
        </Select>
      </SettingsControlRow>
      {saveFailed && <p role="alert" className="text-sm text-destructive">{t("updater.modeSaveFailed", { defaultValue: "Couldn’t save your update preference. Try again." })}</p>}
    </div>
  );
}

export function DesktopUpdateDetails() {
  const { t } = useTranslation();
  const { mode, phase, version, percent, guidance, problem } = useDesktopUpdateStatus();
  function message() {
    switch (phase) {
      case "unavailable":
        return installationGuidance(t, guidance);
      case "checking": return t("updater.checking", { defaultValue: "Checking for updates…" });
      case "downloading": return t("updater.downloading", { defaultValue: "Downloading {{version}} · {{percent}}%", version, percent });
      case "ready": return t("updater.ready", { defaultValue: "Version {{version}} is ready. Restart from the title bar to install it.", version });
      case "installing": return t("updater.installing", { defaultValue: "Installing {{version}}…", version });
      case "current": return t("updater.current", { defaultValue: "Tungstn is up to date." });
      case "error":
        if (problem === "paused") return t("updater.paused", { defaultValue: "Automatic attempts for this version are paused. Retry or use the full installer in Release Notes." });
        if (problem === "install") return t("updater.failedInstall", { defaultValue: "The update did not finish. Retry or download the installer from Release Notes." });
        return t("updater.failedDownload", { defaultValue: "Could not retrieve and verify the update. Check your connection and retry." });
      default: return null;
    }
  }
  if (!mode && phase === "idle") return null;
  const statusText = message();
  return (
    <div className="space-y-2">
      {statusText && <p role="status" className="text-sm text-muted-foreground">{statusText}</p>}
      {phase === "downloading" && <progress value={percent} max={100} aria-label={t("updater.progress", { defaultValue: "Update download" })} />}
      {["idle", "current", "error", "checking"].includes(phase) && (
        <Button variant="outline" disabled={phase === "checking"} onClick={() => { void checkDesktopUpdate(); }}>
          {phase === "error" ? t("updater.retry", { defaultValue: "Retry" }) : t("updater.check", { defaultValue: "Check for updates" })}
        </Button>
      )}
    </div>
  );
}
