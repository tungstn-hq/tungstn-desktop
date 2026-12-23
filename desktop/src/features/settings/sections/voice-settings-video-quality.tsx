import { useTranslation } from "react-i18next";
import { ChevronDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { PreferenceToggleRow } from "@/features/settings/components/preference-toggle-row";
import { SettingsCard } from "@/features/settings/components/settings-card";
import { settings } from "@/features/settings/model/settings-registry";
import type { VoiceCodecPreference, VoiceFrameratePreference } from "@/features/voice";
import {
  VOICE_FRAMERATE_PRESETS,
  normalizeVoiceFrameratePreference,
  resolveVoiceFramerate,
} from "@/features/voice";
import {
  BITRATE_MAX,
  BITRATE_MIN,
  BITRATE_STEP,
  RESOLUTION_OPTIONS,
  type NativeScreenShareCapabilityState,
  type SelectOption,
  formatBitrate,
} from "./voice-settings-model";
import { LabeledSelect, PresetSlider, SliderControl } from "./voice-settings-controls";
import type { PreferenceBinding } from "./voice-settings-panels";
import { ScreenShareRuntimeStatus } from "./voice-settings-screen-share-runtime";
import type { VoipScreenShareRuntime } from "@/core/types";
import { NativeScreenShareCapabilities } from "./voice-settings-native-screen-capabilities";

export interface VideoQualityPanelProps {
  pauseLocalPreviewWhenUnfocused: PreferenceBinding<boolean>;
  codec: PreferenceBinding<string>;
  resolution: PreferenceBinding<string>;
  bitrate: PreferenceBinding<number>;
  framerate: PreferenceBinding<VoiceFrameratePreference>;
  isLoading: boolean;
  codecPreference: VoiceCodecPreference;
  codecOptions: readonly SelectOption[];
  normalizedResolution: (typeof RESOLUTION_OPTIONS)[number]["value"];
  screenShareRuntime: VoipScreenShareRuntime | null;
  nativeScreenShareCapabilities: NativeScreenShareCapabilityState;
}

export function VideoQualitySettingsCard({
  pauseLocalPreviewWhenUnfocused,
  codec,
  resolution,
  bitrate,
  framerate,
  isLoading,
  codecPreference,
  codecOptions,
  normalizedResolution,
  screenShareRuntime,
  nativeScreenShareCapabilities,
}: VideoQualityPanelProps) {
  const { t } = useTranslation();
  const normalizedFramerate = normalizeVoiceFrameratePreference(framerate.value);
  const selectedFramerate = resolveVoiceFramerate(normalizedFramerate);
  const framerateOptions: SelectOption[] = VOICE_FRAMERATE_PRESETS.map((value) => ({
    value: String(value),
    label: `${value} ${t("settings.voice.units.framesPerSecond", {
      defaultValue: "fps",
    })}`,
  }));
  const codecUnavailable = nativeScreenShareCapabilities.status === "ready"
    && codecOptions.some((option) => option.value === codecPreference && option.disabled);

  return (
    <SettingsCard
      setting={settings.voice.videoQuality}
      description={t("settings.voice.videoQuality.description", {
        defaultValue: "Codec and quality changes apply the next time you start sharing your screen.",
      })}
    >
      <PreferenceToggleRow
        setting={settings.voice.pauseLocalPreviewWhenUnfocused}
        description={t(
          "settings.voice.videoQuality.pauseLocalPreviewWhenUnfocused.description",
          {
            defaultValue: "Pause your screen-share preview while Tungstn is unfocused. Your stream keeps running.",
          },
        )}
        checked={pauseLocalPreviewWhenUnfocused.value}
        disabled={isLoading}
        onCheckedChange={(checked) => {
          void pauseLocalPreviewWhenUnfocused.setValue(checked);
        }}
      />

      <LabeledSelect
        id="voice-codec"
        label={t("settings.voice.videoQuality.preferredCodec.title", {
          defaultValue: "Preferred video codec",
        })}
        description={
          <>
            {t("settings.voice.videoQuality.preferredCodec.description", {
              defaultValue: "Auto chooses a supported encoder. Available codecs depend on your device.",
            })}
            {nativeScreenShareCapabilities.status === "loading" && (
              <span className="mt-1 block" role="status">
                {t("settings.voice.videoQuality.preferredCodec.checking", {
                  defaultValue: "Checking available encoders…",
                })}
              </span>
            )}
            {nativeScreenShareCapabilities.status === "error" && (
              <span className="mt-1 block text-destructive" role="status">
                {t("settings.voice.videoQuality.preferredCodec.checkFailed", {
                  defaultValue: "Could not check available encoders. Auto is still available.",
                })}
              </span>
            )}
            {codecUnavailable && (
              <span className="mt-1 block text-destructive" role="status">
                {t("settings.voice.videoQuality.preferredCodec.unavailable", {
                  defaultValue: "Your saved codec is unavailable on this device. Choose Auto or an available codec before sharing.",
                })}
              </span>
            )}
          </>
        }
        value={codecPreference}
        disabled={isLoading}
        options={codecOptions}
        onChange={(value) => { void codec.setValue(value as VoiceCodecPreference); }}
      />

      <PresetSlider
        label={t("settings.voice.videoQuality.maxResolution.title", {
          defaultValue: "Maximum video resolution",
        })}
        description={t("settings.voice.videoQuality.maxResolution.description", {
          defaultValue: "Limit the shared video size. Source uses the original capture resolution.",
        })}
        value={normalizedResolution}
        disabled={isLoading}
        options={RESOLUTION_OPTIONS}
        onChange={(value) => { void resolution.setValue(value); }}
      />

      <SliderControl
        label={t("settings.voice.videoQuality.maxBitrate.title", {
          defaultValue: "Maximum video bitrate",
        })}
        description={t("settings.voice.videoQuality.maxBitrate.description", {
          defaultValue: "Higher values can look sharper but use more upload bandwidth.",
        })}
        value={bitrate.value}
        min={BITRATE_MIN}
        max={BITRATE_MAX}
        step={BITRATE_STEP}
        disabled={isLoading}
        formatValue={formatBitrate}
        onChange={(value) => { void bitrate.setValue(Number(value)); }}
      />

      <LabeledSelect
        id="voice-framerate"
        label={t("settings.voice.videoQuality.maxFramerate.title", {
          defaultValue: "Maximum video framerate",
        })}
        description={t("settings.voice.videoQuality.maxFramerate.description", {
          defaultValue: "Higher values make motion smoother but use more CPU and bandwidth. Output is capped at 60 fps even when capturing a high-refresh display.",
        })}
        value={String(selectedFramerate)}
        disabled={isLoading}
        options={framerateOptions}
        onChange={(value) => {
          void framerate.setValue(Number(value));
        }}
      />

      <Card className="w-full">
        <CardContent>
          <Collapsible className="rounded-md data-[state=open]:bg-muted">
            <CollapsibleTrigger asChild>
              <Button variant="ghost" className="group w-full">
                {t("settings.voice.videoQuality.diagnostics", {
                  defaultValue: "Screen-sharing diagnostics",
                })}
                <ChevronDown
                  aria-hidden="true"
                  className="ml-auto h-4 w-4 shrink-0 transition-transform group-data-[state=open]:rotate-180 motion-reduce:transition-none"
                />
              </Button>
            </CollapsibleTrigger>
            <CollapsibleContent className="flex flex-col gap-2 p-2.5 pt-0 text-sm">
              <NativeScreenShareCapabilities state={nativeScreenShareCapabilities} />
              <ScreenShareRuntimeStatus runtime={screenShareRuntime} />
            </CollapsibleContent>
          </Collapsible>
        </CardContent>
      </Card>
    </SettingsCard>
  );
}
