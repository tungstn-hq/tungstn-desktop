import { Camera, Mic, RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Slider } from "@/components/ui/slider";
import { StatusPanel } from "@/components/ui/status-panel";
import { PreferenceToggleRow } from "@/features/settings/components/preference-toggle-row";
import { SettingsCard } from "@/features/settings/components/settings-card";
import { settings } from "@/features/settings/model/settings-registry";
import type {
  AudioDeviceOption,
  VideoDeviceOption,
} from "@/shared/audio-device-service";
import type { SelectOption } from "./voice-settings-model";
import { LabeledSelect } from "./voice-settings-controls";

export interface PreferenceBinding<T> {
  value: T;
  isLoading: boolean;
  setValue: (value: T) => Promise<void>;
}

interface AudioDeviceInventoryContract {
  inputs: readonly AudioDeviceOption[];
  outputs: readonly AudioDeviceOption[];
  isLoading: boolean;
  isRequestingPermission: boolean;
  hasDeviceLabels: boolean;
  error: string | null;
  refresh: () => Promise<void>;
  requestPermission: () => Promise<void>;
}

interface VideoDeviceInventoryContract {
  inputs: readonly VideoDeviceOption[];
  isLoading: boolean;
  isRequestingPermission: boolean;
  hasDeviceLabels: boolean;
  error: string | null;
  refresh: () => Promise<void>;
  requestPermission: () => Promise<void>;
}

export interface PushToTalkPanelProps {
  enabled: PreferenceBinding<boolean>;
  hasBinding: boolean;
  isLoading: boolean;
  onConfigureShortcut?: () => void;
}

export interface DevicesPanelProps {
  audioInputDevice: PreferenceBinding<string>;
  audioOutputDevice: PreferenceBinding<string>;
  videoInputDevice: PreferenceBinding<string>;
  audioDevices: AudioDeviceInventoryContract;
  videoDevices: VideoDeviceInventoryContract;
  selectedInputDeviceId: string;
  selectedOutputDeviceId: string;
  selectedVideoInputDeviceId: string;
  inputDeviceOptions: readonly SelectOption[];
  outputDeviceOptions: readonly SelectOption[];
  videoInputDeviceOptions: readonly SelectOption[];
  devicesLoading: boolean;
}

export interface AudioProcessingPanelProps {
  noiseGate: PreferenceBinding<boolean>;
  noiseGateThreshold: PreferenceBinding<number>;
  isLoading: boolean;
}

export function PushToTalkSettingsCard({
  enabled,
  hasBinding,
  isLoading,
  onConfigureShortcut,
}: PushToTalkPanelProps) {
  const { t } = useTranslation();
  return (
    <SettingsCard
      setting={settings.voice.pushToTalk}
      description={t("settings.voice.pushToTalk.description", {
        defaultValue: "Transmit voice only while the push-to-talk shortcut is held.",
      })}
    >
      <PreferenceToggleRow
        setting={settings.voice.pushToTalkEnabled}
        description={t("settings.voice.pushToTalk.enable.description", {
          defaultValue: "Keep the microphone closed until the configured shortcut is held.",
        })}
        checked={enabled.value}
        disabled={isLoading}
        onCheckedChange={(checked) => {
          void enabled.setValue(checked);
        }}
      />

      {enabled.value && !hasBinding && (
        <StatusPanel
          variant="warning"
          action={
            onConfigureShortcut && (
              <Button
                type="button"
                variant="outline"
                onClick={onConfigureShortcut}
              >
                {t("settings.voice.pushToTalk.configureKeybind", {
                  defaultValue: "Configure keybind",
                })}
              </Button>
            )
          }
        >
          {t("settings.voice.pushToTalk.noShortcutWarning", {
            defaultValue: "Push to talk is enabled, but no shortcut is configured.",
          })}
        </StatusPanel>
      )}
    </SettingsCard>
  );
}

export function VoiceDevicesSettingsCard({
  audioInputDevice,
  audioOutputDevice,
  videoInputDevice,
  audioDevices,
  videoDevices,
  selectedInputDeviceId,
  selectedOutputDeviceId,
  selectedVideoInputDeviceId,
  inputDeviceOptions,
  outputDeviceOptions,
  videoInputDeviceOptions,
  devicesLoading,
}: DevicesPanelProps) {
  const { t } = useTranslation();
  return (
    <SettingsCard
      setting={settings.voice.devices}
      description={t("settings.voice.devices.description", {
        defaultValue: "Choose the camera and microphone for calls, plus the output used for calls and app sounds.",
      })}
    >
      <LabeledSelect
        id="voice-camera-device"
        label={t("settings.voice.devices.camera.title", { defaultValue: "Camera" })}
        description={t("settings.voice.devices.camera.description", {
          defaultValue: "Camera used when starting video.",
        })}
        value={selectedVideoInputDeviceId}
        disabled={devicesLoading}
        options={videoInputDeviceOptions}
        onChange={(value) => { void videoInputDevice.setValue(value); }}
      />

      <LabeledSelect
        id="voice-input-device"
        label={t("settings.voice.devices.microphone.title", { defaultValue: "Microphone" })}
        description={t("settings.voice.devices.microphone.description", {
          defaultValue: "Microphone used when joining voice.",
        })}
        value={selectedInputDeviceId}
        disabled={devicesLoading}
        options={inputDeviceOptions}
        onChange={(value) => { void audioInputDevice.setValue(value); }}
      />

      <LabeledSelect
        id="voice-output-device"
        label={t("settings.voice.devices.output.title", { defaultValue: "Output" })}
        description={t("settings.voice.devices.output.description", {
          defaultValue: "Speaker or headset used for voice, call sounds, and notifications.",
        })}
        value={selectedOutputDeviceId}
        disabled={devicesLoading}
        options={outputDeviceOptions}
        onChange={(value) => { void audioOutputDevice.setValue(value); }}
      />

      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          variant="outline"
          disabled={audioDevices.isLoading || videoDevices.isLoading}
          onClick={() => {
            void audioDevices.refresh();
            void videoDevices.refresh();
          }}
        >
          <RefreshCw className="h-4 w-4" aria-hidden="true" />
          {t("common.actions.refresh", { defaultValue: "Refresh" })}
        </Button>
        {!audioDevices.hasDeviceLabels && (
          <Button
            type="button"
            variant="outline"
            disabled={audioDevices.isRequestingPermission}
            onClick={() => { void audioDevices.requestPermission(); }}
          >
            <Mic className="h-4 w-4" aria-hidden="true" />
            {t("settings.voice.devices.allowMicrophoneAccess", {
              defaultValue: "Allow microphone access",
            })}
          </Button>
        )}
        {!videoDevices.hasDeviceLabels && (
          <Button
            type="button"
            variant="outline"
            disabled={videoDevices.isRequestingPermission}
            onClick={() => { void videoDevices.requestPermission(); }}
          >
            <Camera className="h-4 w-4" aria-hidden="true" />
            {t("settings.voice.devices.allowCameraAccess", {
              defaultValue: "Allow camera access",
            })}
          </Button>
        )}
      </div>

      {audioDevices.error && (
        <StatusPanel variant="warning">
          {audioDevices.error}
        </StatusPanel>
      )}
      {videoDevices.error && (
        <StatusPanel variant="warning">
          {videoDevices.error}
        </StatusPanel>
      )}
    </SettingsCard>
  );
}

export function AudioProcessingSettingsCard({
  noiseGate,
  noiseGateThreshold,
  isLoading,
}: AudioProcessingPanelProps) {
  const { t } = useTranslation();
  return (
    <SettingsCard
      setting={settings.voice.audioProcessing}
      description={t("settings.voice.audioProcessing.description", {
        defaultValue: "Shape microphone handling before audio leaves the app.",
      })}
    >
      <PreferenceToggleRow
        setting={settings.voice.noiseGate}
        description={t("settings.voice.audioProcessing.noiseGate.description", {
          defaultValue: "Suppress quiet background noise when your microphone is idle.",
        })}
        checked={noiseGate.value}
        disabled={isLoading}
        onCheckedChange={(checked) => { void noiseGate.setValue(checked); }}
      />

      <div className="space-y-3 py-3">
        <div className="flex min-w-0 flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1 basis-56">
            <p className="text-sm font-medium text-foreground">
              {t("settings.voice.audioProcessing.noiseGateThreshold.title", {
                defaultValue: "Noise gate threshold",
              })}
            </p>
            <p className="text-xs text-muted-foreground">
              {t("settings.voice.audioProcessing.noiseGateThreshold.description", {
                defaultValue: "Higher values make the gate cut in sooner. Range: -80 dB to 0 dB.",
              })}
            </p>
          </div>
          <div className="min-w-16 shrink-0 rounded-md border border-border bg-background px-2.5 py-1 text-right text-sm text-foreground">
            {t("settings.voice.units.decibels", {
              defaultValue: "{{value}} dB",
              value: noiseGateThreshold.value,
            })}
          </div>
        </div>
        <Slider
          size="lg"
          min={-80}
          max={0}
          step={1}
          value={[noiseGateThreshold.value]}
          disabled={isLoading || !noiseGate.value}
          onValueChange={([value]) => { void noiseGateThreshold.setValue(value ?? -40); }}
        />
      </div>
    </SettingsCard>
  );
}
