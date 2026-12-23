export {
  SOUNDBOARD_COMPAT_CHANNELS,
  SOUNDBOARD_COMPAT_MAX_DURATION_SECONDS,
  SOUNDBOARD_COMPAT_MAX_FRAMES,
  SOUNDBOARD_COMPAT_SAMPLE_RATE,
  SOUNDBOARD_DECODED_CACHE_MAX_BYTES,
  SOUNDBOARD_FADE_OUT_SECONDS,
  SOUNDBOARD_FADE_TARGET_GAIN,
  SOUNDBOARD_MAX_CONCURRENT_PER_SENDER,
  SOUNDBOARD_MAX_PLAYBACK_DURATION_SECONDS,
  SOUNDBOARD_STALE_TRIGGER_MS,
  SOUNDBOARD_TARGET_LUFS,
  SoundboardAudioEngine,
  computeDownwardLufsScale,
  encodeBytesToBase64,
  getSoundboardAudioEngine,
  interleaveAudioBufferToStereoI16Bytes,
  soundboardAudioEngine,
  soundboardDecodedCacheKey,
} from "./audio/soundboard-audio-engine";
export type {
  SoundboardAudioEngineOptions,
  SoundboardAudioSource,
  SoundboardDecodedCacheStats,
  SoundboardPreviewParams,
  SoundboardPreviewResult,
  SoundboardRemoteTriggerParams,
  SoundboardTriggerResult,
} from "./audio/soundboard-audio-engine";
export {
  MAX_AUDIO_INPUT_FILE_BYTES,
  MAX_UPLOAD_BYTES,
  MAX_UPLOAD_DURATION_SEC,
  MIN_TRIM_WINDOW_SEC,
  SOUNDBOARD_SHORTCODE_PATTERN,
  SOUNDBOARD_STATE_MAX_BYTES,
  SOUNDBOARD_UPLOAD_ACCEPT,
  TRIM_WINDOW_MAX_SEC,
  UPLOAD_PEAK_CEILING_DBFS,
  UPLOAD_PEAK_CEILING_LINEAR,
  UPLOAD_TARGET_LUFS,
  displayNameFromFilename,
  downsamplePcm,
  encodePcmToWavBytes,
  encodeTrimmedAudioToWavWithinBudget,
  extractWaveformPeaks,
  getSupportedOpusMediaRecorderMimeType,
  sliceAndNormalizeAudioBuffer,
  slugifySoundboardShortcode,
} from "./audio/waveform-trimmer";
export type {
  EncodedUploadAudio,
  SlicedAudioResult,
} from "./audio/waveform-trimmer";
export {
  createSoundboardCommands,
  resolveFavoriteSlotSound,
  soundboardCommands,
} from "./commands";
export type {
  ResolveFavoriteSlotSoundParams,
  ResolvedFavoriteSlotSound,
  SoundboardCommandDeps,
} from "./commands";
export { SoundboardAvatarToast } from "./components/soundboard-avatar-toast";
export type { SoundboardAvatarToastProps } from "./components/soundboard-avatar-toast";
export {
  SoundboardEntrancePicker,
  collectEligibleEntranceOptions,
  entranceRefKey,
} from "./components/soundboard-entrance-picker";
export type {
  CollectEligibleEntranceOptionsParams,
  EntranceSoundOption,
  SoundboardEntrancePickerProps,
} from "./components/soundboard-entrance-picker";
export { SoundboardPackManager } from "./components/soundboard-pack-manager";
export type { SoundboardPackManagerProps } from "./components/soundboard-pack-manager";
export { SoundboardPopover } from "./components/soundboard-popover";
export type { SoundboardPopoverProps } from "./components/soundboard-popover";
export {
  SOUNDBOARD_PRIVACY_DISCLOSURE_DEFAULT,
  SOUNDBOARD_PRIVACY_DISCLOSURE_ENCRYPTED,
  SoundboardUploadDialog,
} from "./components/soundboard-upload-dialog";
export type {
  SoundboardUploadDialogProps,
  SoundboardUploadSubmitPayload,
} from "./components/soundboard-upload-dialog";
export {
  SoundboardSharePackDialog,
  parseShareInviteUserIds,
  soundboardRoomMatrixToUrl,
} from "./components/soundboard-share-pack-dialog";
export type { SoundboardSharePackDialogProps } from "./components/soundboard-share-pack-dialog";
export {
  DEFAULT_SOUNDBOARD_MASTER_VOLUME,
  clampSoundboardMasterVolume,
  createSoundboardAudioPreferenceStore,
  soundboardMasterVolumeToScalar,
  useSoundboardAudioPreferenceStore,
} from "./state/soundboard-audio-preferences";
export type {
  MutedSoundboardSendersByAccount,
  SoundboardAudioPreferenceState,
  SoundboardAudioPreferenceStore,
} from "./state/soundboard-audio-preferences";
export {
  BUILTIN_SOUNDBOARD_MXC_PREFIX,
  SOUNDBOARD_TOAST_DEFAULT_DURATION_MS,
  SOUNDBOARD_TOAST_MAX_DURATION_MS,
  SOUNDBOARD_TOAST_MIN_DURATION_MS,
  createSoundboardStore,
  soundboardRoomStateKey,
  useSoundboardStore,
} from "./state/soundboard-store";
export type {
  ActiveSoundboardToast,
  ActiveVoiceSoundboardContext,
  CreateSoundboardStoreOptions,
  ResolvedSoundMetadata,
  SoundboardBridge,
  SoundboardState,
  SoundboardStore,
  TriggerSoundParams,
  VoipSoundboardPlayedPayload,
  VoipSoundboardStoppedPayload,
} from "./state/soundboard-store";
export {
  ENTRANCE_SOUND_E2EE_DELAY_MS,
  ENTRANCE_SOUND_MAX_PARTICIPANTS,
  ENTRANCE_SOUND_UNENCRYPTED_DELAY_MS,
  evaluateEntranceSoundReadiness,
  getActiveVoiceSoundboardContext,
  resolveEntranceSoundForRoom,
  startSoundboardVoiceLifecycle,
} from "./state/soundboard-voice-lifecycle";
export type {
  EntranceSoundReadiness,
  EntranceSoundReadinessInput,
  ResolvedEntranceSound,
  SoundboardVoiceLifecycleDeps,
} from "./state/soundboard-voice-lifecycle";
