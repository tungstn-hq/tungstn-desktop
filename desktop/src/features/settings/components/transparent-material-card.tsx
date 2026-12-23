import { useState } from "react";
import { RotateCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { StatusPanel } from "@/components/ui/status-panel";
import {
  restartForWindowTheme,
  type SystemThemeSnapshot,
  type TransparentMaterialCapabilities,
} from "@/core/platform/system-theme";
import { PreferenceToggleRow } from "@/features/settings/components/preference-toggle-row";
import { settings } from "@/features/settings/model/settings-registry";

type RestartFeedbackReason = "active-transfers" | "manual";

interface RestartFeedbackState {
  reason: RestartFeedbackReason;
  enabled: boolean;
  windowTransparent: boolean;
}

function getDescription(t: TFunction, caps: TransparentMaterialCapabilities): string {
  switch (caps.backend) {
    case "macos-vibrancy":
      return t("settings.appearance.theme.transparentMaterial.descriptionMacos", {
        defaultValue: "Make the top bar and space rail use macOS translucent vibrancy.",
      });
    case "windows-acrylic":
      return t("settings.appearance.theme.transparentMaterial.descriptionWindows", {
        defaultValue: "Make the top bar and space rail use Windows Acrylic material.",
      });
    case "linux-wayland-alpha":
      return t("settings.appearance.theme.transparentMaterial.descriptionWayland", {
        defaultValue:
          "Make the top bar and space rail translucent for Wayland compositors with blur (such as Hyprland, Niri, SwayFX, or KDE Plasma with force-blur). Requires a restart.",
      });
    case "unsupported":
      return t("settings.appearance.theme.transparentMaterial.unsupported", {
        defaultValue:
          "Transparent window material is available on macOS, Windows 11 (22H2+), and Linux Wayland sessions.",
      });
  }
}

interface TransparentMaterialCardProps {
  systemSnapshot: SystemThemeSnapshot;
  enabled: boolean;
  disabled: boolean;
  onEnabledChange: (checked: boolean) => Promise<void>;
}

export function TransparentMaterialCard({
  systemSnapshot,
  enabled,
  disabled,
  onEnabledChange,
}: TransparentMaterialCardProps) {
  const { t } = useTranslation();
  const [isRestarting, setIsRestarting] = useState(false);
  const [restartFeedback, setRestartFeedback] = useState<RestartFeedbackState | null>(null);

  const caps = systemSnapshot.transparentMaterial;
  const accessibilityPaused =
    caps.supported
    && enabled
    && (systemSnapshot.prefersReducedTransparency || systemSnapshot.inForcedColorsMode);
  const showRestartNotice =
    caps.supported
    && caps.requiresRestart
    && enabled !== caps.windowTransparent
    && (!enabled || !accessibilityPaused);
  const activeRestartFeedback =
    showRestartNotice
    && restartFeedback !== null
    && restartFeedback.enabled === enabled
    && restartFeedback.windowTransparent === caps.windowTransparent
      ? restartFeedback.reason
      : null;

  const handleToggle = async (checked: boolean) => {
    setRestartFeedback(null);
    await onEnabledChange(checked);
  };

  const handleRestart = async () => {
    setRestartFeedback(null);
    setIsRestarting(true);
    try {
      const result = await restartForWindowTheme();
      if (!result.started && result.reason) {
        setRestartFeedback({
          reason: result.reason === "active-transfers" ? "active-transfers" : "manual",
          enabled,
          windowTransparent: caps.windowTransparent,
        });
      }
    } finally {
      setIsRestarting(false);
    }
  };

  const restartMessage = enabled
    ? t("settings.appearance.theme.transparentMaterial.restartToEnable", {
        defaultValue: "Restart Tungstn to apply transparent window material.",
      })
    : t("settings.appearance.theme.transparentMaterial.restartToDisable", {
        defaultValue:
          "Opaque chrome restored. Restart Tungstn to disable the transparent window surface completely.",
      });

  return (
    <div className="space-y-3 border-t border-border/70 pt-5">
      <PreferenceToggleRow
        setting={settings.appearance.transparentMaterial}
        badge={
          caps.experimental ? (
            <Badge variant="secondary" className="px-2 py-0 text-[11px] font-medium">
              {t("settings.appearance.theme.transparentMaterial.experimental", {
                defaultValue: "Experimental",
              })}
            </Badge>
          ) : undefined
        }
        description={getDescription(t, caps)}
        checked={caps.supported && enabled}
        disabled={disabled || !caps.supported}
        onCheckedChange={(checked) => {
          void handleToggle(checked);
        }}
      />

      {accessibilityPaused && (
        <StatusPanel variant="info" className="rounded-lg">
          {t("settings.appearance.theme.transparentMaterial.accessibilityPaused", {
            defaultValue:
              "Paused while your system's Reduce Transparency or High Contrast setting is enabled.",
          })}
        </StatusPanel>
      )}

      {showRestartNotice && (
        <StatusPanel
          variant="info"
          className="rounded-lg"
          action={
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={disabled || isRestarting}
              onClick={() => {
                void handleRestart();
              }}
            >
              <RotateCw className="size-3.5" aria-hidden="true" />
              {t("settings.appearance.theme.transparentMaterial.restartNow", {
                defaultValue: "Restart now",
              })}
            </Button>
          }
        >
          {restartMessage}
        </StatusPanel>
      )}

      {activeRestartFeedback === "active-transfers" && (
        <StatusPanel variant="warning" className="rounded-lg">
          {t("settings.appearance.theme.transparentMaterial.restartBlockedTransfers", {
            defaultValue: "Wait for active downloads or uploads to finish before restarting.",
          })}
        </StatusPanel>
      )}

      {activeRestartFeedback === "manual" && (
        <StatusPanel variant="info" className="rounded-lg">
          {t("settings.appearance.theme.transparentMaterial.restartManually", {
            defaultValue: "Quit and relaunch Tungstn to apply this change.",
          })}
        </StatusPanel>
      )}

      {caps.backend === "linux-wayland-alpha" && enabled && (
        <p className="rounded-xl border border-border/70 bg-card px-3.5 py-2.5 text-xs text-muted-foreground">
          {t("settings.appearance.theme.transparentMaterial.waylandTip", {
            defaultValue:
              "Tungstn renders per-pixel transparency on the outer frame; your Wayland compositor controls background blur. Match app ID {{appId}} if your compositor uses per-window blur rules.",
            appId: "chat.tungstn",
          })}
        </p>
      )}
    </div>
  );
}
