import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useAudioDeviceInventory } from "@/hooks/use-audio-devices";
import { useVideoDeviceInventory } from "@/hooks/use-video-devices";
import { settings } from "@/features/settings/model/settings-registry";
import { useToggleSetting } from "@/features/settings/model/use-toggle-setting";
import { preferenceKeys, usePreference } from "@/hooks/use-preference";
import {
  SYSTEM_DEFAULT_AUDIO_DEVICE_ID,
  SYSTEM_DEFAULT_VIDEO_DEVICE_ID,
  normalizeAudioDevicePreference,
  normalizeVideoDevicePreference,
} from "@/shared/audio-device-service";
import {
  DEFAULT_VOICE_FRAMERATE,
  isVoiceFrameratePreference,
  normalizeVoiceCodecPublishPreferenceForPlatform,
  selectScreenShareRuntime,
  type VoiceFrameratePreference,
  useNativeMediaRuntimeStore,
  useVoiceStore,
} from "@/features/voice";
import {
  DEFAULT_BITRATE,
  type NativeScreenShareCapabilityState,
  buildCodecSelectOptions,
  buildDeviceSelectOptions,
  hasConfiguredPushToTalkBinding,
  normalizeResolution,
} from "./voice-settings-model";
import {
  AudioProcessingSettingsCard,
  PushToTalkSettingsCard,
  VoiceDevicesSettingsCard,
} from "./voice-settings-panels";
import { VideoQualitySettingsCard } from "./voice-settings-video-quality";
import { getNativeScreenShareCapabilities } from "@/core/bridge/voip";

interface VoiceSettingsSectionProps {
  onConfigurePushToTalkShortcut?: () => void;
}

export function VoiceSettingsSection({
  onConfigurePushToTalkShortcut,
}: VoiceSettingsSectionProps) {
  const { t } = useTranslation();
  const pauseLocalPreviewWhenUnfocused = useToggleSetting(
    settings.voice.pauseLocalPreviewWhenUnfocused,
  );
  const noiseGate = useToggleSetting(settings.voice.noiseGate);
  const noiseGateThreshold = usePreference<number>(preferenceKeys.voipNoiseGateThreshold, -42);
  const bitrate = usePreference<number>(preferenceKeys.voipBitrate, DEFAULT_BITRATE);
  const framerate = usePreference<VoiceFrameratePreference>(
    preferenceKeys.voipFramerate,
    DEFAULT_VOICE_FRAMERATE,
    isVoiceFrameratePreference,
  );
  const codec = usePreference<string>(preferenceKeys.voipCodec, "auto");
  const resolution = usePreference<string>(preferenceKeys.voipResolution, "720p");
  const pushToTalkEnabled = useToggleSetting(settings.voice.pushToTalkEnabled);
  const audioInputDevice = usePreference<string>(
    preferenceKeys.audioInputDeviceId,
    SYSTEM_DEFAULT_AUDIO_DEVICE_ID,
  );
  const audioOutputDevice = usePreference<string>(
    preferenceKeys.audioOutputDeviceId,
    SYSTEM_DEFAULT_AUDIO_DEVICE_ID,
  );
  const videoInputDevice = usePreference<string>(
    preferenceKeys.videoInputDeviceId,
    SYSTEM_DEFAULT_VIDEO_DEVICE_ID,
  );
  const systemShortcuts = usePreference<string>(
    preferenceKeys.systemShortcuts,
    "",
  );
  const audioDevices = useAudioDeviceInventory();
  const videoDevices = useVideoDeviceInventory();
  const [nativeScreenShareCapabilities, setNativeScreenShareCapabilities] =
    useState<NativeScreenShareCapabilityState>({ status: "loading" });
  const activeVoiceSessionId = useVoiceStore((state) =>
    state.joinState.status === "success" ? state.joinState.data.sessionId : null,
  );
  const screenShareRuntime = useNativeMediaRuntimeStore((state) =>
    selectScreenShareRuntime(state, activeVoiceSessionId),
  );

  useEffect(() => {
    let cancelled = false;
    async function detectNativeScreenShare() {
      setNativeScreenShareCapabilities({ status: "loading" });
      try {
        const capabilities = await getNativeScreenShareCapabilities();
        if (!cancelled) {
          setNativeScreenShareCapabilities({ status: "ready", capabilities });
        }
      } catch (error) {
        if (!cancelled) {
          setNativeScreenShareCapabilities({
            status: "error",
            message: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
    void detectNativeScreenShare();
    return () => {
      cancelled = true;
    };
  }, []);

  const isLoading =
    pauseLocalPreviewWhenUnfocused.isLoading ||
    noiseGate.isLoading ||
    noiseGateThreshold.isLoading ||
    bitrate.isLoading ||
    framerate.isLoading ||
    codec.isLoading ||
    resolution.isLoading ||
    pushToTalkEnabled.isLoading ||
    systemShortcuts.isLoading;

  const codecPreference =
    normalizeVoiceCodecPublishPreferenceForPlatform(codec.value);

  const selectedInputDeviceId = normalizeAudioDevicePreference(audioInputDevice.value);
  const selectedOutputDeviceId = normalizeAudioDevicePreference(audioOutputDevice.value);
  const selectedVideoInputDeviceId = normalizeVideoDevicePreference(videoInputDevice.value);
  const inputDeviceOptions = buildDeviceSelectOptions(
    audioDevices.inputs,
    selectedInputDeviceId,
    t("settings.voice.devices.selectedMicrophoneUnavailable", {
      defaultValue: "Selected microphone unavailable",
    }),
  );
  const outputDeviceOptions = buildDeviceSelectOptions(
    audioDevices.outputs,
    selectedOutputDeviceId,
    t("settings.voice.devices.selectedOutputUnavailable", {
      defaultValue: "Selected output unavailable",
    }),
  );
  const videoInputDeviceOptions = buildDeviceSelectOptions(
    videoDevices.inputs,
    selectedVideoInputDeviceId,
    t("settings.voice.devices.selectedCameraUnavailable", {
      defaultValue: "Selected camera unavailable",
    }),
  );
  const devicesLoading =
    audioInputDevice.isLoading ||
    audioOutputDevice.isLoading ||
    videoInputDevice.isLoading ||
    audioDevices.isLoading ||
    videoDevices.isLoading;

  return (
    <div className="space-y-10">
      <PushToTalkSettingsCard
        enabled={pushToTalkEnabled}
        hasBinding={hasConfiguredPushToTalkBinding(systemShortcuts.value)}
        isLoading={isLoading}
        onConfigureShortcut={onConfigurePushToTalkShortcut}
      />

      <VoiceDevicesSettingsCard
        audioInputDevice={audioInputDevice}
        audioOutputDevice={audioOutputDevice}
        videoInputDevice={videoInputDevice}
        audioDevices={audioDevices}
        videoDevices={videoDevices}
        selectedInputDeviceId={selectedInputDeviceId}
        selectedOutputDeviceId={selectedOutputDeviceId}
        selectedVideoInputDeviceId={selectedVideoInputDeviceId}
        inputDeviceOptions={inputDeviceOptions}
        outputDeviceOptions={outputDeviceOptions}
        videoInputDeviceOptions={videoInputDeviceOptions}
        devicesLoading={devicesLoading}
      />

      <AudioProcessingSettingsCard
        noiseGate={noiseGate}
        noiseGateThreshold={noiseGateThreshold}
        isLoading={isLoading}
      />

      <VideoQualitySettingsCard
        pauseLocalPreviewWhenUnfocused={pauseLocalPreviewWhenUnfocused}
        codec={codec}
        resolution={resolution}
        bitrate={bitrate}
        framerate={framerate}
        isLoading={isLoading}
        codecPreference={codecPreference}
        codecOptions={buildCodecSelectOptions(
          nativeScreenShareCapabilities,
        )}
        normalizedResolution={normalizeResolution(resolution.value)}
        screenShareRuntime={screenShareRuntime}
        nativeScreenShareCapabilities={nativeScreenShareCapabilities}
      />
    </div>
  );
}
