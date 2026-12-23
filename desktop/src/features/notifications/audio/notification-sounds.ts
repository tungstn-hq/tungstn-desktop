import { getGlobalAudioPlaybackService } from "@/shared/audio-playback-service";
import {
  readNotificationAudioFileAsDataUrl,
  selectNotificationAudioFile,
} from "@/core/platform/notification-files";

const notificationSoundModules = import.meta.glob("../../../../assets/sound/notify_message/*.ogg", {
  eager: true,
  import: "default",
}) as Record<string, string>;

const callRingingSoundModules = import.meta.glob("../../../../assets/sound/call_ringing/*.ogg", {
  eager: true,
  import: "default",
}) as Record<string, string>;

const commonSoundModules = import.meta.glob("../../../../assets/sound/common/*.ogg", {
  eager: true,
  import: "default",
}) as Record<string, string>;

export type SoundPreferenceValue = string;
export type NotificationAudioKind =
  | "message"
  | "mention"
  | "call-incoming"
  | "call-outgoing";
export type CommonSoundEventKind =
  | "mute-mic"
  | "unmute-mic"
  | "deafen-audio"
  | "undeafen-audio"
  | "voice-chat-join"
  | "voice-chat-leave";
export type SoundOption = {
  value: string;
  label: string;
  assetPath: string;
};

export const CUSTOM_SOUND_SENTINEL = "__custom__";
export const CUSTOM_SOUND_PREFIX = "custom:";

export const NOTIFICATION_SOUND_OPTIONS = buildSoundOptions(notificationSoundModules, "notify:");
export const CALL_RINGING_SOUND_OPTIONS = buildSoundOptions(callRingingSoundModules, "ring:");
const ALL_SOUND_OPTIONS = [...NOTIFICATION_SOUND_OPTIONS, ...CALL_RINGING_SOUND_OPTIONS];

const LEGACY_NOTIFICATION_SOUND_MAP: Record<string, string> = {
  "preset-a": "notify:M_1",
  "preset-b": "notify:M_2",
  "preset-c": "notify:M_3",
};

const LEGACY_CALL_RINGING_SOUND_MAP: Record<string, string> = {
  "preset-a": "ring:A",
  "preset-b": "ring:B",
  "preset-c": "ring:C",
};

const COMMON_SOUND_EVENT_STEMS: Record<CommonSoundEventKind, string> = {
  "mute-mic": "MUTE",
  "unmute-mic": "UNMUTE",
  "deafen-audio": "DEAFEN",
  "undeafen-audio": "UNDEAFEN",
  "voice-chat-join": "VOICE_CH_JOIN",
  "voice-chat-leave": "VOICE_CH_LEAVE",
};

export interface NotificationAudioConfig {
  enabled: boolean;
  onlyWhenUnfocused: boolean;
  volume: number;
  messageSound: SoundPreferenceValue;
  mentionSound: SoundPreferenceValue;
  incomingCallSound: SoundPreferenceValue;
  outgoingCallSound: SoundPreferenceValue;
  suppressedByPresence: boolean;
}

const DEFAULT_CONFIG: NotificationAudioConfig = {
  enabled: true,
  onlyWhenUnfocused: false,
  volume: 0.7,
  messageSound: "notify:M_1",
  mentionSound: "notify:M_2",
  incomingCallSound: "ring:A",
  outgoingCallSound: "ring:B",
  suppressedByPresence: false,
};

let config: NotificationAudioConfig = DEFAULT_CONFIG;
const resolvedCustomSoundCache = new Map<string, string>();
let activePreviewSoundValue: SoundPreferenceValue | null = null;

export function setNotificationAudioConfig(nextConfig: Partial<NotificationAudioConfig>): void {
  config = { ...config, ...nextConfig };
}

export function getNotificationAudioConfig(): NotificationAudioConfig {
  return config;
}

export function isCustomSoundValue(value: string): value is `${typeof CUSTOM_SOUND_PREFIX}${string}` {
  return value.startsWith(CUSTOM_SOUND_PREFIX);
}

export function makeCustomSoundValue(id: string, name?: string): SoundPreferenceValue {
  return CUSTOM_SOUND_PREFIX + id + (name ? "?" + new URLSearchParams({ name }).toString() : "");
}

function customSoundSelection(value: string): { id: string; name: string | null } | null {
  const [id, query] = value.slice(CUSTOM_SOUND_PREFIX.length).split("?", 2);
  if (!id || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.(?:ogg|mp3|wav|flac|m4a)$/.test(id)) return null;
  return { id, name: new URLSearchParams(query).get("name") };
}

function isCallAudioKind(kind: NotificationAudioKind): boolean {
  return kind === "call-incoming" || kind === "call-outgoing";
}

function defaultPreset(kind: NotificationAudioKind): string {
  switch (kind) {
    case "call-incoming":
      return DEFAULT_CONFIG.incomingCallSound;
    case "call-outgoing":
      return DEFAULT_CONFIG.outgoingCallSound;
    case "mention":
      return DEFAULT_CONFIG.mentionSound;
    case "message":
      return DEFAULT_CONFIG.messageSound;
  }
}

function configuredSoundForKind(kind: NotificationAudioKind): SoundPreferenceValue {
  switch (kind) {
    case "call-incoming":
      return normalizeNotificationSoundValue(config.incomingCallSound, kind);
    case "call-outgoing":
      return normalizeNotificationSoundValue(config.outgoingCallSound, kind);
    case "mention":
      return normalizeNotificationSoundValue(config.mentionSound, kind);
    case "message":
      return normalizeNotificationSoundValue(config.messageSound, kind);
  }
}

export function normalizeNotificationSoundValue(
  value: string,
  kind: NotificationAudioKind,
): SoundPreferenceValue {
  if (isCustomSoundValue(value)) return customSoundSelection(value) ? value : defaultPreset(kind);
  const callKind = isCallAudioKind(kind);
  const legacyMap = callKind ? LEGACY_CALL_RINGING_SOUND_MAP : LEGACY_NOTIFICATION_SOUND_MAP;
  const mapped = legacyMap[value] ?? value;
  if (callKind) {
    return CALL_RINGING_SOUND_OPTIONS.some((option) => option.value === mapped)
      ? mapped
      : defaultPreset(kind);
  }
  return mapped || defaultPreset(kind);
}

export function soundLabelForValue(value: string): string {
  const normalized = ALL_SOUND_OPTIONS.find((option) => option.value === value);
  if (normalized) return normalized.label;
  if (isCustomSoundValue(value)) {
    return customSoundSelection(value)?.name || "Custom sound";
  }
  return "Unknown sound";
}

export function getSoundOptionsForKind(kind: NotificationAudioKind): readonly SoundOption[] {
  return isCallAudioKind(kind) ? CALL_RINGING_SOUND_OPTIONS : NOTIFICATION_SOUND_OPTIONS;
}

export async function selectCustomSound(): Promise<SoundPreferenceValue | null> {
  const selected = await selectNotificationAudioFile();
  if (!selected) return null;
  return makeCustomSoundValue(selected.path, selected.name);
}

let previewGeneration = 0;

export async function previewNotificationSound(
  value: SoundPreferenceValue,
  volume: number,
  options?: { loop?: boolean; onEnded?: () => void },
): Promise<void> {
  stopNotificationSoundPreview();
  const generation = previewGeneration;

  const source = await resolveSoundSource(value);
  if (!source || generation !== previewGeneration) return;

  await playResolvedSound(value, source, volume, options);
}

export async function playNotificationSound(
  kind: NotificationAudioKind,
  options?: { soundOverride?: SoundPreferenceValue | null; windowFocused?: boolean },
): Promise<void> {
  if (!config.enabled || config.suppressedByPresence) return;
  const isWindowFocused = options?.windowFocused ?? document.hasFocus();
  if (config.onlyWhenUnfocused && isWindowFocused) return;

  const defaultSound = configuredSoundForKind(kind);
  const roomSound =
    isCallAudioKind(kind) || !options?.soundOverride
      ? null
      : normalizeNotificationSoundValue(options.soundOverride, kind);

  stopNotificationSoundPreview();
  for (const sound of new Set([roomSound, defaultSound, defaultPreset(kind)])) {
    if (!sound) continue;
    const source = await resolveSoundSource(sound);
    if (!source) continue;
    await playResolvedSound(sound, source, config.volume);
    return;
  }
}

export async function playCommonSoundEvent(kind: CommonSoundEventKind): Promise<void> {
  if (!config.enabled || config.suppressedByPresence) return;

  const source = resolveCommonSoundSource(kind);
  if (!source) return;

  await getGlobalAudioPlaybackService()
    .play({
      id: `common:${kind}`,
      source,
      volume: config.volume,
    })
    .catch(() => undefined);
}

export async function resolveSoundSource(value: SoundPreferenceValue): Promise<string | null> {
  const preset = ALL_SOUND_OPTIONS.find((option) => option.value === value);
  if (preset) return preset.assetPath;

  if (!isCustomSoundValue(value)) return null;

  const selection = customSoundSelection(value);
  if (!selection) return null;
  const cached = resolvedCustomSoundCache.get(selection.id);
  if (cached) return cached;

  const dataUrl = await readNotificationAudioFileAsDataUrl(selection.id).catch(() => null);
  if (!dataUrl) return null;
  resolvedCustomSoundCache.set(selection.id, dataUrl);
  return dataUrl;
}

export function stopNotificationSoundPreview(): void {
  previewGeneration += 1;
  void getGlobalAudioPlaybackService().stop();
  activePreviewSoundValue = null;
}

export function isNotificationSoundPreviewActive(value?: SoundPreferenceValue): boolean {
  if (!getGlobalAudioPlaybackService().isActive()) return false;
  if (value === undefined) return true;
  return activePreviewSoundValue === value;
}

async function playResolvedSound(
  value: SoundPreferenceValue,
  source: string,
  volume: number,
  options?: { loop?: boolean; onEnded?: () => void },
): Promise<void> {
  const playback = getGlobalAudioPlaybackService();
  activePreviewSoundValue = value;
  try {
    await playback.play({
      id: value,
      source,
      volume,
      loop: options?.loop,
      onEnded: () => {
        if (activePreviewSoundValue === value) {
          activePreviewSoundValue = null;
          options?.onEnded?.();
        }
      },
    });
  } catch {
    if (activePreviewSoundValue === value) {
      activePreviewSoundValue = null;
    }
  }
}

function buildSoundOptions(modules: Record<string, string>, prefix: string): SoundOption[] {
  return Object.entries(modules)
    .map(([path, assetPath]) => {
      const match = path.match(/\/([^/]+)\.ogg$/);
      const stem = match?.[1];
      if (!stem) return null;
      return {
        value: `${prefix}${stem}`,
        label: stem.replaceAll("_", " "),
        assetPath,
      };
    })
    .filter((option): option is SoundOption => option !== null)
    .sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }));
}

function resolveCommonSoundSource(kind: CommonSoundEventKind): string | null {
  const stem = COMMON_SOUND_EVENT_STEMS[kind];
  const entry = Object.entries(commonSoundModules).find(([path]) => path.endsWith(`/${stem}.ogg`));
  return entry?.[1] ?? null;
}
