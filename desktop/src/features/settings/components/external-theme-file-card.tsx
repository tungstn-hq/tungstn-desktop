import { useState } from "react";
import { AlertTriangle, Check, Copy, FilePlus2, RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { Button } from "@/components/ui/button";
import {
  createExternalThemeTemplate,
  reloadExternalThemeFile,
  type ExternalThemeColorMap,
  type ExternalThemeFileState,
  type ExternalThemeTemplateSeed,
} from "@/core/platform/system-theme";
import { PreferenceToggleRow } from "@/features/settings/components/preference-toggle-row";
import { settings } from "@/features/settings/model/settings-registry";
import {
  getActiveExternalThemeColors,
  updateSharedSystemThemeSnapshot,
  type ThemePolarity,
} from "@/features/theming";
import { useClipboardCopy } from "@/hooks/use-clipboard-copy";

const PREVIEW_COLOR_KEYS: readonly (keyof ExternalThemeColorMap)[] = [
  "primary",
  "background",
  "card",
  "sidebar",
  "border",
  "destructive",
  "success",
  "warning",
];

function getValidStatusText(t: TFunction, enabled: boolean, name?: string): string {
  if (name) {
    if (enabled) {
      return t("settings.appearance.theme.externalFile.statusActiveNamed", {
        defaultValue: "Active: {{name}}",
        name,
      });
    }
    return t("settings.appearance.theme.externalFile.statusDetectedNamed", {
      defaultValue: "Detected: {{name}}",
      name,
    });
  }
  if (enabled) {
    return t("settings.appearance.theme.externalFile.statusActive", {
      defaultValue: "Active theme.json",
    });
  }
  return t("settings.appearance.theme.externalFile.statusDetected", {
    defaultValue: "Valid theme.json detected",
  });
}

interface ExternalThemeFileCardProps {
  externalTheme: ExternalThemeFileState;
  activePolarity: ThemePolarity;
  enabled: boolean;
  disabled: boolean;
  starterSeed: ExternalThemeTemplateSeed;
  onEnabledChange: (checked: boolean) => Promise<void>;
}

export function ExternalThemeFileCard({
  externalTheme,
  activePolarity,
  enabled,
  disabled,
  starterSeed,
  onEnabledChange,
}: ExternalThemeFileCardProps) {
  const { t } = useTranslation();
  const [isBusy, setIsBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const { copiedValue, copy } = useClipboardCopy<string>(externalTheme.filePath);
  const pathCopied = copiedValue === "path";

  const handleToggle = async (checked: boolean) => {
    setActionError(null);
    await onEnabledChange(checked);
    if (checked) {
      const refreshed = await reloadExternalThemeFile();
      if (refreshed) {
        updateSharedSystemThemeSnapshot(refreshed);
      }
    }
  };

  const handleReload = async () => {
    setActionError(null);
    setIsBusy(true);
    try {
      const refreshed = await reloadExternalThemeFile();
      if (refreshed) {
        updateSharedSystemThemeSnapshot(refreshed);
      }
    } finally {
      setIsBusy(false);
    }
  };

  const handleCreateStarter = async () => {
    setActionError(null);
    setIsBusy(true);
    try {
      const result = await createExternalThemeTemplate(starterSeed);
      if (!result) {
        setActionError(
          t("settings.appearance.theme.externalFile.createFailed", {
            defaultValue: "Could not create starter theme.json file.",
          }),
        );
        return;
      }
      updateSharedSystemThemeSnapshot(result.snapshot);
      if (result.snapshot.externalTheme?.status === "valid" && !enabled) {
        await onEnabledChange(true);
      }
    } finally {
      setIsBusy(false);
    }
  };

  const activeSwatches =
    externalTheme.status === "valid"
      ? PREVIEW_COLOR_KEYS
          .map((key) => getActiveExternalThemeColors(externalTheme.theme, activePolarity)[key])
          .filter((color): color is string => typeof color === "string")
      : [];

  return (
    <div className="space-y-3 border-t border-border/70 pt-5">
      <PreferenceToggleRow
        setting={settings.appearance.useExternalThemeFile}
        description={t("settings.appearance.theme.externalFile.description", {
          defaultValue:
            "Load colors dynamically from a local theme.json file managed by your desktop shell or dotfile setup.",
        })}
        checked={enabled}
        disabled={disabled}
        onCheckedChange={(checked) => {
          void handleToggle(checked);
        }}
      />

      <div className="space-y-3 rounded-xl border border-border/70 bg-card p-3.5">
        <div className="flex items-center gap-2">
          <code
            className="min-w-0 flex-1 truncate rounded-md bg-muted/60 px-2.5 py-1.5 font-mono text-xs text-foreground"
            title={externalTheme.filePath}
          >
            {externalTheme.filePath}
          </code>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={disabled}
            onClick={() => {
              void copy(externalTheme.filePath, "path");
            }}
          >
            {pathCopied ? (
              <Check className="size-3.5" aria-hidden="true" />
            ) : (
              <Copy className="size-3.5" aria-hidden="true" />
            )}
            {pathCopied
              ? t("settings.appearance.theme.externalFile.copied", {
                  defaultValue: "Copied",
                })
              : t("settings.appearance.theme.externalFile.copyPath", {
                  defaultValue: "Copy path",
                })}
          </Button>
        </div>

        {externalTheme.status === "valid" && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              {activeSwatches.length > 0 && (
                <div className="flex items-center gap-1" aria-hidden="true">
                  {activeSwatches.map((hex, index) => (
                    <span
                      key={`${hex}-${index}`}
                      className="inline-block size-3.5 rounded-full border border-border/80"
                      style={{ backgroundColor: hex }}
                    />
                  ))}
                </div>
              )}
              <span className="truncate text-xs text-muted-foreground">
                {getValidStatusText(t, enabled, externalTheme.theme.name)}
              </span>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={disabled || isBusy}
              onClick={() => {
                void handleReload();
              }}
            >
              <RefreshCw className="size-3.5" aria-hidden="true" />
              {t("settings.appearance.theme.externalFile.reload", {
                defaultValue: "Reload",
              })}
            </Button>
          </div>
        )}

        {externalTheme.status === "missing" && (
          <div className="space-y-2.5">
            <div className="space-y-1 text-xs text-muted-foreground">
              <p>
                {t("settings.appearance.theme.externalFile.statusMissing", {
                  defaultValue: "File not found yet.",
                })}
              </p>
              {enabled && (
                <p>
                  {t("settings.appearance.theme.externalFile.fallbackNotice", {
                    defaultValue:
                      "Using your selected preset until a valid theme.json is available.",
                  })}
                </p>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={disabled || isBusy}
                onClick={() => {
                  void handleCreateStarter();
                }}
              >
                <FilePlus2 className="size-3.5" aria-hidden="true" />
                {t("settings.appearance.theme.externalFile.createStarter", {
                  defaultValue: "Create starter file",
                })}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={disabled || isBusy}
                onClick={() => {
                  void handleReload();
                }}
              >
                <RefreshCw className="size-3.5" aria-hidden="true" />
                {t("settings.appearance.theme.externalFile.reload", {
                  defaultValue: "Reload",
                })}
              </Button>
            </div>
          </div>
        )}

        {externalTheme.status === "invalid" && (
          <div className="space-y-2.5">
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
              <div className="min-w-0 space-y-0.5">
                <p className="font-medium">
                  {t("settings.appearance.theme.externalFile.statusInvalid", {
                    defaultValue: "Invalid theme.json",
                  })}
                </p>
                <p className="break-words">{externalTheme.error}</p>
                {enabled && (
                  <p className="text-muted-foreground">
                    {t("settings.appearance.theme.externalFile.fallbackNotice", {
                      defaultValue:
                        "Using your selected preset until a valid theme.json is available.",
                    })}
                  </p>
                )}
              </div>
            </div>
            <div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={disabled || isBusy}
                onClick={() => {
                  void handleReload();
                }}
              >
                <RefreshCw className="size-3.5" aria-hidden="true" />
                {t("settings.appearance.theme.externalFile.reload", {
                  defaultValue: "Reload",
                })}
              </Button>
            </div>
          </div>
        )}

        {actionError && (
          <p role="alert" className="text-xs text-destructive">
            {actionError}
          </p>
        )}
      </div>
    </div>
  );
}
