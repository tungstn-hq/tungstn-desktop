import { Settings2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { LinuxDesktopEnvironment } from "@/features/settings/model/system-shortcut-platform";
import { cn } from "@/lib/utils";
import {
  settingTargetId,
  settings,
  translateSettingTitle,
} from "@/features/settings/model/settings-registry";
import { useTranslation } from "react-i18next";

interface SystemShortcutStatusPanelProps {
  backendLabel: string;
  statusLabel: string;
  message: string | null;
  backendReady: boolean;
  desktopEnvironment: LinuxDesktopEnvironment | null;
  portalVersion: number | null;
  showInputMonitoringSettingsButton: boolean;
  inputMonitoringSettingsBusy: boolean;
  onOpenInputMonitoringSettings: () => void;
  supportsNativeShortcutToggle: boolean;
  nativeHelperStarted: boolean;
  nativeGlobalShortcutsEnabled: boolean;
  nativeGlobalShortcutsPreferenceLoading: boolean;
  onSetNativeGlobalShortcutsEnabled: (enabled: boolean) => void;
}

export function SystemShortcutStatusPanel({
  backendLabel,
  statusLabel,
  message,
  backendReady,
  desktopEnvironment,
  portalVersion,
  showInputMonitoringSettingsButton,
  inputMonitoringSettingsBusy,
  onOpenInputMonitoringSettings,
  supportsNativeShortcutToggle,
  nativeHelperStarted,
  nativeGlobalShortcutsEnabled,
  nativeGlobalShortcutsPreferenceLoading,
  onSetNativeGlobalShortcutsEnabled,
}: SystemShortcutStatusPanelProps) {
  const { t } = useTranslation();
  const classes = systemShortcutStatusClasses(backendReady);
  const nativeHelperDescription = nativeHelperStarted
    ? t("settings.shortcuts.system.nativeSidecar.enabled", {
        defaultValue: "Enabled for system-wide keybinds.",
      })
    : nativeGlobalShortcutsEnabled
      ? t("settings.shortcuts.system.nativeSidecar.notRunning", {
          defaultValue:
            "Not running. Fix the permission issue, then enable it again.",
        })
      : t("settings.shortcuts.system.nativeSidecar.disabled", {
          defaultValue: "Disabled until you enable it.",
        });
  const showChips =
    showInputMonitoringSettingsButton ||
    portalVersion !== null ||
    desktopEnvironment !== null;

  return (
    <>
      <div
        className={cn(
          "grid gap-3 rounded-xl border px-5 py-4 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center",
          classes.panel,
        )}
      >
        <div>
          <div
            className={cn(
              "text-xs font-medium uppercase",
              classes.secondaryText,
            )}
          >
            {backendLabel}
          </div>
          <div className={cn("mt-1 text-sm font-medium", classes.statusText)}>
            {statusLabel}
          </div>
          {message && (
            <div className={cn("mt-1 text-xs", classes.secondaryText)}>
              {message}
            </div>
          )}
        </div>
        {showChips && (
          <div className="flex flex-wrap items-center gap-2 sm:justify-self-end">
            {showInputMonitoringSettingsButton && (
              <Button
                type="button"
                variant="outline"
                disabled={inputMonitoringSettingsBusy}
                onClick={onOpenInputMonitoringSettings}
              >
                <Settings2 className="h-4 w-4" />
                {t("settings.shortcuts.system.openInputMonitoring", {
                  defaultValue: "Open Input Monitoring",
                })}
              </Button>
            )}
            {desktopEnvironment && (
              <div
                className={cn(
                  "w-fit rounded-md border px-2.5 py-1 text-xs",
                  classes.chip,
                )}
              >
                {desktopEnvironment.label}
              </div>
            )}
            {portalVersion !== null && (
              <div
                className={cn(
                  "w-fit rounded-md border px-2.5 py-1 text-xs",
                  classes.chip,
                )}
              >
                {t("settings.shortcuts.system.portalVersion", {
                  defaultValue: "Portal v{{version}}",
                  version: portalVersion,
                })}
              </div>
            )}
          </div>
        )}
      </div>

      {supportsNativeShortcutToggle && (
        <div
          className="grid gap-3 py-3 outline-none transition-[border-color,box-shadow] data-[setting-focused=true]:border-ring data-[setting-focused=true]:ring-2 data-[setting-focused=true]:ring-ring/40 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center"
          data-setting-id={settingTargetId(settings.shortcuts.nativeGlobalShortcuts)}
          tabIndex={-1}
        >
          <div>
            <div className="text-sm font-medium text-foreground">
              {translateSettingTitle(t, settings.shortcuts.nativeGlobalShortcuts)}
            </div>
            <div className="mt-1 text-xs text-muted-foreground">
              {nativeHelperDescription}
            </div>
          </div>
          <Button
            type="button"
            variant={nativeHelperStarted ? "outline" : "default"}
            disabled={nativeGlobalShortcutsPreferenceLoading}
            onClick={() => {
              onSetNativeGlobalShortcutsEnabled(!nativeHelperStarted);
            }}
          >
            {nativeHelperStarted
              ? t("settings.shortcuts.system.nativeSidecar.disable", {
                  defaultValue: "Disable",
                })
              : t("settings.shortcuts.system.nativeSidecar.enable", {
                  defaultValue: "Enable",
                })}
          </Button>
        </div>
      )}
    </>
  );
}

function systemShortcutStatusClasses(backendReady: boolean) {
  if (backendReady) {
    return {
      panel: "border-success/30 bg-success/10",
      statusText: "text-success",
      secondaryText: "text-success/85",
      chip: "border-success/25 bg-success/10 text-success",
    };
  }
  return {
    panel: "border-warning/30 bg-warning/10",
    statusText: "text-warning",
    secondaryText: "text-warning/90",
    chip: "border-warning/25 bg-warning/10 text-warning",
  };
}
