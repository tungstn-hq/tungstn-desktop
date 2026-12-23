import { useMemo, useState, type ReactNode } from "react";
import { Moon, RotateCcw, Sun, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { Button } from "@/components/ui/button";
import { ChoiceCardButton } from "@/components/ui/choice-card-button";
import type { ExternalThemeTemplateSeed } from "@/core/platform/system-theme";
import { ExternalThemeFileCard } from "@/features/settings/components/external-theme-file-card";
import { TransparentMaterialCard } from "@/features/settings/components/transparent-material-card";
import {
  ColorField,
  ColorRowsHeader,
} from "@/features/settings/components/name-style-paint-controls";
import { PreferenceToggleRow } from "@/features/settings/components/preference-toggle-row";
import { settings } from "@/features/settings/model/settings-registry";
import { useToggleSetting } from "@/features/settings/model/use-toggle-setting";
import {
  oklchStringToHex,
  parseCustomThemeColors,
  resolveEffectiveThemePolarity,
  resolveTheme,
  serializeCustomThemeColors,
  THEME_PRESETS,
  useSystemThemeSnapshot,
  type ThemeCustomColors,
  type ThemePresetDefinition,
  type ThemePresetId,
} from "@/features/theming";
import { preferenceKeys, usePreference } from "@/hooks/use-preference";

function translatePresetName(t: TFunction, id: ThemePresetId): string {
  switch (id) {
    case "default":
      return t("settings.appearance.theme.presets.default", { defaultValue: "Tungstn" });
    case "glacier":
      return t("settings.appearance.theme.presets.glacier", { defaultValue: "Glacier" });
    case "moss":
      return t("settings.appearance.theme.presets.moss", { defaultValue: "Forest Moss" });
    case "ember":
      return t("settings.appearance.theme.presets.ember", { defaultValue: "Ember" });
    case "amethyst":
      return t("settings.appearance.theme.presets.amethyst", { defaultValue: "Amethyst" });
    case "sakura":
      return t("settings.appearance.theme.presets.sakura", { defaultValue: "Rosewood" });
    case "oled":
      return t("settings.appearance.theme.presets.oled", { defaultValue: "Pitch OLED" });
    case "system":
      return t("settings.appearance.theme.presets.system", { defaultValue: "System" });
  }
}

interface ThemeSettingsControlsProps {
  disabled?: boolean;
}

export function ThemeSettingsControls({ disabled = false }: ThemeSettingsControlsProps) {
  const { t } = useTranslation();
  const theme = usePreference<string>(preferenceKeys.theme, "dark");
  const followSystemTheme = useToggleSetting(settings.appearance.followSystemTheme);
  const themePreset = usePreference<string>(preferenceKeys.themePreset, "default");
  const useSystemColors = useToggleSetting(settings.appearance.useSystemColors);
  const transparentMaterial = useToggleSetting(settings.appearance.transparentMaterial);
  const useExternalThemeFile = useToggleSetting(settings.appearance.useExternalThemeFile);
  const themeCustomColorsRaw = usePreference<string>(preferenceKeys.themeCustomColors, "");
  const systemSnapshot = useSystemThemeSnapshot();
  const [invalidCustomFields, setInvalidCustomFields] = useState<Set<keyof ThemeCustomColors>>(
    () => new Set(),
  );

  const customColors = useMemo(
    () => parseCustomThemeColors(themeCustomColorsRaw.value),
    [themeCustomColorsRaw.value],
  );

  const isLoading =
    disabled
    || theme.isLoading
    || followSystemTheme.isLoading
    || themePreset.isLoading
    || useSystemColors.isLoading
    || transparentMaterial.isLoading
    || useExternalThemeFile.isLoading
    || themeCustomColorsRaw.isLoading;

  const { polarity: activePolarity } = resolveEffectiveThemePolarity({
    theme: theme.value,
    followSystemTheme: followSystemTheme.value,
    useExternalThemeFile: useExternalThemeFile.value,
    systemSnapshot,
  });

  const activeResolved = useMemo(
    () =>
      resolveTheme({
        presetId: themePreset.value,
        polarity: activePolarity,
        useSystemColors: useSystemColors.value,
        useExternalThemeFile: useExternalThemeFile.value,
        customColors,
        systemSnapshot,
      }),
    [
      activePolarity,
      customColors,
      systemSnapshot,
      themePreset.value,
      useExternalThemeFile.value,
      useSystemColors.value,
    ],
  );

  const starterSeed: ExternalThemeTemplateSeed = useMemo(
    () => ({
      polarity: activePolarity,
      colors: {
        primary: oklchStringToHex(activeResolved.tokens.primary, "#5B7CFA").toLowerCase(),
        background: activeResolved.windowBackgroundHex.toLowerCase(),
        card: oklchStringToHex(activeResolved.tokens.card, "#18181B").toLowerCase(),
        sidebar: oklchStringToHex(activeResolved.tokens.sidebar, "#141418").toLowerCase(),
        border: oklchStringToHex(activeResolved.tokens.border, "#2E2E34").toLowerCase(),
      },
    }),
    [activePolarity, activeResolved],
  );

  const hasCustomOverrides = Boolean(
    customColors.primary || customColors.background || customColors.sidebar,
  );

  const setFieldValidity = (field: keyof ThemeCustomColors, valid: boolean) => {
    setInvalidCustomFields((current) => {
      const next = new Set(current);
      if (valid) next.delete(field);
      else next.add(field);
      return next;
    });
  };

  const updateCustomColor = (field: keyof ThemeCustomColors, hex: string | undefined) => {
    const next: ThemeCustomColors = { ...customColors };
    if (hex) {
      next[field] = hex;
    } else {
      delete next[field];
    }
    void themeCustomColorsRaw.setValue(serializeCustomThemeColors(next));
  };

  const primaryHex =
    customColors.primary ?? oklchStringToHex(activeResolved.tokens.primary, "#5B7CFA");
  const backgroundHex =
    customColors.background ?? activeResolved.windowBackgroundHex.toUpperCase();
  const sidebarHex =
    customColors.sidebar ?? oklchStringToHex(activeResolved.tokens.sidebar, "#141418");

  const systemColorsDescription = systemSnapshot.supportsSystemColors
    ? t("settings.appearance.theme.systemColors.description", {
        defaultValue: "Derive accents and focus rings from your operating system accent color.",
      })
    : t("settings.appearance.theme.systemColors.unsupported", {
        defaultValue: "Your operating system did not expose an accent color.",
      });

  return (
    <div className="space-y-6">
      <div className="space-y-3">
        <PreferenceToggleRow
          setting={settings.appearance.followSystemTheme}
          description={t("settings.appearance.theme.followSystem.description", {
            defaultValue: "Automatically use the OS light or dark mode.",
          })}
          checked={followSystemTheme.value}
          disabled={isLoading}
          onCheckedChange={(checked) => {
            void followSystemTheme.setValue(checked);
          }}
        />

        <div className="grid gap-2 sm:grid-cols-2">
          <PolarityButton
            label={t("settings.appearance.theme.dark", { defaultValue: "Dark" })}
            icon={<Moon className="h-4 w-4" />}
            active={!followSystemTheme.value && theme.value === "dark"}
            disabled={isLoading || followSystemTheme.value}
            onClick={() => {
              void theme.setValue("dark");
            }}
          />
          <PolarityButton
            label={t("settings.appearance.theme.light", { defaultValue: "Light" })}
            icon={<Sun className="h-4 w-4" />}
            active={!followSystemTheme.value && theme.value === "light"}
            disabled={isLoading || followSystemTheme.value}
            onClick={() => {
              void theme.setValue("light");
            }}
          />
        </div>
      </div>

      <div className="space-y-3 border-t border-border/70 pt-5">
        <div>
          <p className="text-sm font-medium text-foreground">
            {t("settings.appearance.theme.presets.title", { defaultValue: "Theme preset" })}
          </p>
          <p className="text-xs text-muted-foreground">
            {t("settings.appearance.theme.presets.description", {
              defaultValue: "Every preset includes tuned dark and light palettes.",
            })}
          </p>
        </div>

        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
          {THEME_PRESETS.map((preset) => {
            const isSystemPreset = preset.id === "system";
            const presetDisabled =
              isLoading
              || (isSystemPreset && !systemSnapshot.supportsSystemColors && themePreset.value !== "system");
            const preview = resolveTheme({
              presetId: preset.id,
              polarity: activePolarity,
              useSystemColors: useSystemColors.value || isSystemPreset,
              systemSnapshot,
            });
            return (
              <ThemePresetCard
                key={preset.id}
                preset={preset}
                label={translatePresetName(t, preset.id)}
                selected={themePreset.value === preset.id}
                disabled={presetDisabled}
                tokens={preview.tokens}
                onClick={() => {
                  void themePreset.setValue(preset.id);
                }}
              />
            );
          })}
        </div>
      </div>

      <div className="space-y-2 border-t border-border/70 pt-5">
        <PreferenceToggleRow
          setting={settings.appearance.useSystemColors}
          description={systemColorsDescription}
          checked={systemSnapshot.supportsSystemColors && useSystemColors.value}
          disabled={isLoading || !systemSnapshot.supportsSystemColors}
          onCheckedChange={(checked) => {
            void useSystemColors.setValue(checked);
          }}
        />
        {systemSnapshot.supportsSystemColors && systemSnapshot.accentColor && (
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <span
              className="inline-block size-3.5 rounded-full border border-border/80"
              style={{ backgroundColor: systemSnapshot.accentColor }}
              aria-hidden="true"
            />
            <span>
              {t("settings.appearance.theme.systemColors.detectedAccent", {
                defaultValue: "Detected OS accent: {{color}}",
                color: systemSnapshot.accentColor.toUpperCase(),
              })}
            </span>
          </div>
        )}
      </div>

      <TransparentMaterialCard
        systemSnapshot={systemSnapshot}
        enabled={transparentMaterial.value}
        disabled={isLoading}
        onEnabledChange={(checked) => transparentMaterial.setValue(checked)}
      />

      {systemSnapshot.platform === "linux" && systemSnapshot.externalTheme !== null && (
        <ExternalThemeFileCard
          externalTheme={systemSnapshot.externalTheme}
          activePolarity={activePolarity}
          enabled={useExternalThemeFile.value}
          disabled={isLoading}
          starterSeed={starterSeed}
          onEnabledChange={(checked) => useExternalThemeFile.setValue(checked)}
        />
      )}

      <div className="space-y-3 border-t border-border/70 pt-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <p className="text-sm font-medium text-foreground">
              {t("settings.appearance.theme.customColors.title", {
                defaultValue: "Custom color overrides",
              })}
            </p>
            <p className="text-xs text-muted-foreground">
              {t("settings.appearance.theme.customColors.description", {
                defaultValue: "Fine-tune the primary accent, canvas background, or sidebar surface.",
              })}
            </p>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={isLoading || !hasCustomOverrides}
            onClick={() => {
              setInvalidCustomFields(new Set());
              void themeCustomColorsRaw.setValue("");
            }}
          >
            <RotateCcw className="size-3.5" />
            {t("settings.appearance.theme.customColors.reset", {
              defaultValue: "Reset overrides",
            })}
          </Button>
        </div>

        <div
          className="divide-y divide-border/70 overflow-hidden rounded-xl border border-border/70 bg-card"
          data-settings-group
        >
          <ColorRowsHeader actions="remove" />
          <ColorField
            color={primaryHex}
            label={t("settings.appearance.theme.customColors.primary", {
              defaultValue: "Primary accent",
            })}
            disabled={isLoading}
            actionLayout="remove"
            onChange={(value) => updateCustomColor("primary", value)}
            onValidity={(valid) => setFieldValidity("primary", valid)}
            actions={
              customColors.primary ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="size-8"
                  disabled={isLoading}
                  aria-label={t("settings.appearance.theme.customColors.clearPrimary", {
                    defaultValue: "Reset primary accent",
                  })}
                  onClick={() => updateCustomColor("primary", undefined)}
                >
                  <X className="size-4" />
                </Button>
              ) : null
            }
          />
          <ColorField
            color={backgroundHex}
            label={t("settings.appearance.theme.customColors.background", {
              defaultValue: "Background surface",
            })}
            disabled={isLoading}
            actionLayout="remove"
            onChange={(value) => updateCustomColor("background", value)}
            onValidity={(valid) => setFieldValidity("background", valid)}
            actions={
              customColors.background ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="size-8"
                  disabled={isLoading}
                  aria-label={t("settings.appearance.theme.customColors.clearBackground", {
                    defaultValue: "Reset background surface",
                  })}
                  onClick={() => updateCustomColor("background", undefined)}
                >
                  <X className="size-4" />
                </Button>
              ) : null
            }
          />
          <ColorField
            color={sidebarHex}
            label={t("settings.appearance.theme.customColors.sidebar", {
              defaultValue: "Sidebar surface",
            })}
            disabled={isLoading}
            actionLayout="remove"
            onChange={(value) => updateCustomColor("sidebar", value)}
            onValidity={(valid) => setFieldValidity("sidebar", valid)}
            actions={
              customColors.sidebar ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="size-8"
                  disabled={isLoading}
                  aria-label={t("settings.appearance.theme.customColors.clearSidebar", {
                    defaultValue: "Reset sidebar surface",
                  })}
                  onClick={() => updateCustomColor("sidebar", undefined)}
                >
                  <X className="size-4" />
                </Button>
              ) : null
            }
          />
          {invalidCustomFields.size > 0 && (
            <p role="alert" className="px-5 py-3 text-sm text-destructive">
              {t("settings.account.nameStyle.hexHelp", {
                defaultValue: "Enter a six-digit hex color, such as #A78BFA.",
              })}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

interface PolarityButtonProps {
  label: string;
  icon: ReactNode;
  active: boolean;
  disabled?: boolean;
  onClick: () => void;
}

function PolarityButton({ label, icon, active, disabled, onClick }: PolarityButtonProps) {
  return (
    <ChoiceCardButton
      className="rounded-xl px-5 py-4 data-[selected=false]:border-border/70 data-[selected=false]:bg-card"
      disabled={disabled}
      onClick={onClick}
      selected={active}
    >
      <span className="flex h-8 w-8 items-center justify-center rounded-md bg-accent text-accent-foreground">
        {icon}
      </span>
      <span className="text-sm font-medium">{label}</span>
    </ChoiceCardButton>
  );
}

interface ThemePresetCardProps {
  preset: ThemePresetDefinition;
  label: string;
  selected: boolean;
  disabled: boolean;
  tokens: Record<string, string>;
  onClick: () => void;
}

function ThemePresetCard({
  label,
  selected,
  disabled,
  tokens,
  onClick,
}: ThemePresetCardProps) {
  return (
    <ChoiceCardButton
      selected={selected}
      disabled={disabled}
      onClick={onClick}
      contentAlignment="start"
      className="flex-col items-stretch gap-2.5 rounded-xl p-2.5 data-[selected=false]:border-border/70 data-[selected=false]:bg-card"
    >
      <div
        className="flex h-12 w-full overflow-hidden rounded-lg border"
        style={{
          backgroundColor: tokens.background,
          borderColor: tokens.border,
        }}
        aria-hidden="true"
      >
        <div
          className="flex w-1/4 flex-col gap-1 border-r p-1.5"
          style={{
            backgroundColor: tokens.sidebar,
            borderColor: tokens.border,
          }}
        >
          <span
            className="h-1.5 w-full rounded-full"
            style={{ backgroundColor: tokens["sidebar-accent"] }}
          />
          <span
            className="h-1.5 w-3/4 rounded-full opacity-60"
            style={{ backgroundColor: tokens["sidebar-foreground"] }}
          />
        </div>
        <div className="flex flex-1 flex-col justify-between p-1.5">
          <div
            className="flex items-center gap-1.5 rounded-md border px-1.5 py-1"
            style={{
              backgroundColor: tokens.card,
              borderColor: tokens.border,
            }}
          >
            <span
              className="h-2 w-6 rounded-full"
              style={{ backgroundColor: tokens.primary }}
            />
            <span
              className="h-1.5 flex-1 rounded-full opacity-55"
              style={{ backgroundColor: tokens.foreground }}
            />
          </div>
          <span
            className="h-1 w-2/3 rounded-full opacity-35"
            style={{ backgroundColor: tokens["muted-foreground"] }}
          />
        </div>
      </div>
      <span className="truncate text-xs font-medium text-foreground">{label}</span>
    </ChoiceCardButton>
  );
}
