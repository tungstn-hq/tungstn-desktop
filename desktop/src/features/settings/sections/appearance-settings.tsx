import { useEffect, useState } from "react";
import { Type } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Slider } from "@/components/ui/slider";
import { PreferenceToggleRow } from "@/features/settings/components/preference-toggle-row";
import { SettingsCard } from "@/features/settings/components/settings-card";
import { ThemeSettingsControls } from "@/features/settings/components/theme-settings-controls";
import { settings } from "@/features/settings/model/settings-registry";
import { useToggleSetting } from "@/features/settings/model/use-toggle-setting";
import { preferenceKeys, usePreference } from "@/hooks/use-preference";
import { useTranslation } from "react-i18next";

export function AppearanceSettingsSection() {
  const { t } = useTranslation();
  const appScale = usePreference<number>(preferenceKeys.appScale, 1);
  const textScale = usePreference<number>(preferenceKeys.textScale, 1);
  const showUsernameStyles = useToggleSetting(settings.appearance.showUsernameStyles);
  const colorNamesByRole = useToggleSetting(settings.appearance.colorNamesByRole);
  const animateUsernameGradients = useToggleSetting(settings.appearance.animateUsernameGradients);
  const showRoomAvatars = useToggleSetting(settings.appearance.showRoomAvatars);
  const showMemberCardBackgrounds = useToggleSetting(settings.appearance.showMemberCardBackgrounds);
  const [appScaleDraft, setAppScaleDraft] = useState("1.00");
  const [textScaleDraft, setTextScaleDraft] = useState("1.00");

  useEffect(() => {
    setAppScaleDraft(appScale.value.toFixed(2));
  }, [appScale.value]);

  useEffect(() => {
    setTextScaleDraft(textScale.value.toFixed(2));
  }, [textScale.value]);

  const isLoading =
    appScale.isLoading ||
    textScale.isLoading ||
    showRoomAvatars.isLoading ||
    showMemberCardBackgrounds.isLoading;

  const numericAppScale = Number(appScaleDraft);
  const parsedAppScale = Number.isFinite(numericAppScale)
    ? Math.min(1.5, Math.max(0.8, numericAppScale))
    : appScale.value;
  const hasPendingAppScaleChange = Math.abs(parsedAppScale - appScale.value) > 0.001;
  const numericTextScale = Number(textScaleDraft);
  const parsedTextScale = Number.isFinite(numericTextScale)
    ? Math.min(2.0, Math.max(0.5, numericTextScale))
    : textScale.value;
  const hasPendingTextScaleChange = Math.abs(parsedTextScale - textScale.value) > 0.001;

  return (
    <div className="space-y-10">
      <SettingsCard setting={settings.appearance.usernameStyles} description={t("settings.appearance.usernameStyles.description", { defaultValue: "Choose how published name styles appear on this device. Your public style stays the same." })}>
        <PreferenceToggleRow setting={settings.appearance.showUsernameStyles} description={t("settings.appearance.usernameStyles.showDescription", { defaultValue: "Use published fonts and readable colors for names." })} checked={showUsernameStyles.value} disabled={showUsernameStyles.isLoading} onCheckedChange={(value) => { void showUsernameStyles.setValue(value); }} />
        <PreferenceToggleRow setting={settings.appearance.colorNamesByRole} description={t("settings.appearance.usernameStyles.colorByRoleDescription", { defaultValue: "Tint sender names in rooms using their role color, keeping gradient styles." })} checked={colorNamesByRole.value} disabled={colorNamesByRole.isLoading} onCheckedChange={(value) => { void colorNamesByRole.setValue(value); }} />
        <PreferenceToggleRow setting={settings.appearance.animateUsernameGradients} description={t("settings.appearance.usernameStyles.animateDescription", { defaultValue: "Allow gentle gradient motion when reduced motion is off." })} checked={animateUsernameGradients.value} disabled={animateUsernameGradients.isLoading || !showUsernameStyles.value} onCheckedChange={(value) => { void animateUsernameGradients.setValue(value); }} />
      </SettingsCard>
      <SettingsCard
        setting={settings.appearance.theme}
        description={t("settings.appearance.theme.description", {
          defaultValue: "Choose a palette, light or dark mode, or match your system colors.",
        })}
      >
        <ThemeSettingsControls />
      </SettingsCard>

      <SettingsCard
        setting={settings.appearance.scaling}
        description={t("settings.appearance.scaling.description", {
          defaultValue: "Resize the interface and text without restarting.",
        })}
      >
        <div className="space-y-3">
          <div className="flex min-w-0 flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 flex-1 basis-56">
              <p className="text-sm font-medium text-foreground">
                {t("settings.appearance.scaling.appScale.title", { defaultValue: "App scale" })}
              </p>
              <p className="text-xs text-muted-foreground">
                {t("settings.appearance.scaling.appScale.description", {
                  defaultValue: "Adjusts the overall UI size. Range: 0.80 to 1.50.",
                })}
              </p>
            </div>
            <div className="min-w-16 shrink-0 rounded-md border border-border bg-background px-2.5 py-1 text-right text-sm text-foreground">
              {appScale.value.toFixed(2)}x
            </div>
          </div>

          <Slider
            size="lg"
            min={0.8}
            max={1.5}
            step={0.05}
            value={[Number(appScaleDraft)]}
            disabled={isLoading}
            onValueChange={([val]) => {
              setAppScaleDraft((val ?? 1).toFixed(2));
            }}
          />

          <div className="flex flex-wrap items-center gap-2">
            <Input
              type="number"
              min="0.8"
              max="1.5"
              step="0.05"
              value={appScaleDraft}
              disabled={isLoading}
              onChange={(event) => setAppScaleDraft(event.currentTarget.value)}
              className="w-24"
            />
            <Button
              variant="default"
              disabled={isLoading || !hasPendingAppScaleChange}
              onClick={() => {
                setAppScaleDraft(parsedAppScale.toFixed(2));
                void appScale.setValue(parsedAppScale);
              }}
            >
              {t("common.actions.apply", { defaultValue: "Apply" })}
            </Button>
            <Button
              variant="ghost"
              disabled={isLoading || (appScale.value === 1 && !hasPendingAppScaleChange)}
              onClick={() => {
                setAppScaleDraft("1.00");
                void appScale.setValue(1);
              }}
            >
              {t("common.actions.reset", { defaultValue: "Reset" })}
            </Button>
          </div>
        </div>

        <div className="space-y-3 border-t border-border/70 pt-5">
          <div className="flex min-w-0 flex-wrap items-start justify-between gap-3">
            <div className="flex min-w-0 flex-1 basis-56 items-start gap-3">
              <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-background/70 text-muted-foreground">
                <Type className="h-4 w-4" />
              </span>
              <div className="min-w-0">
                <p className="text-sm font-medium text-foreground">
                  {t("settings.appearance.scaling.textScale.title", { defaultValue: "Text scale" })}
                </p>
                <p className="text-xs text-muted-foreground">
                  {t("settings.appearance.scaling.textScale.description", {
                    defaultValue: "Adjusts base font size. Range: 0.50 to 2.00.",
                  })}
                </p>
              </div>
            </div>
            <div className="min-w-16 shrink-0 rounded-md border border-border bg-background px-2.5 py-1 text-right text-sm text-foreground">
              {textScale.value.toFixed(2)}x
            </div>
          </div>

          <Slider
            size="lg"
            min={0.5}
            max={2.0}
            step={0.05}
            value={[Number(textScaleDraft)]}
            disabled={isLoading}
            onValueChange={([val]) => {
              setTextScaleDraft((val ?? 1).toFixed(2));
            }}
          />

          <div className="flex flex-wrap items-center gap-2">
            <Input
              type="number"
              min="0.5"
              max="2.0"
              step="0.05"
              value={textScaleDraft}
              disabled={isLoading}
              onChange={(event) => setTextScaleDraft(event.currentTarget.value)}
              className="w-24"
            />
            <Button
              variant="default"
              disabled={isLoading || !hasPendingTextScaleChange}
              onClick={() => {
                setTextScaleDraft(parsedTextScale.toFixed(2));
                void textScale.setValue(parsedTextScale);
              }}
            >
              {t("common.actions.apply", { defaultValue: "Apply" })}
            </Button>
            <Button
              variant="ghost"
              disabled={isLoading || (textScale.value === 1 && !hasPendingTextScaleChange)}
              onClick={() => {
                setTextScaleDraft("1.00");
                void textScale.setValue(1);
              }}
            >
              {t("common.actions.reset", { defaultValue: "Reset" })}
            </Button>
          </div>
        </div>
      </SettingsCard>

      <SettingsCard
        setting={settings.appearance.roomVisuals}
        description={t("settings.appearance.roomVisuals.description", {
          defaultValue: "Choose how rooms appear in your room list.",
        })}
      >
        <PreferenceToggleRow
          setting={settings.appearance.showRoomAvatars}
          description={t("settings.appearance.roomVisuals.useRoomAvatars.description", {
            defaultValue: "Show room avatar images in the room list when available.",
          })}
          checked={showRoomAvatars.value}
          disabled={isLoading}
          onCheckedChange={(checked) => {
            void showRoomAvatars.setValue(checked);
          }}
        />
        <PreferenceToggleRow
          setting={settings.appearance.showMemberCardBackgrounds}
          description={t("settings.appearance.roomVisuals.memberCardBackgrounds.description", {
            defaultValue: "Show custom images and GIFs behind member list rows. Turn off to avoid downloading them. Compact member drawers do not render card backgrounds.",
          })}
          checked={showMemberCardBackgrounds.value}
          disabled={isLoading}
          onCheckedChange={(checked) => {
            void showMemberCardBackgrounds.setValue(checked);
          }}
        />
      </SettingsCard>
    </div>
  );
}
