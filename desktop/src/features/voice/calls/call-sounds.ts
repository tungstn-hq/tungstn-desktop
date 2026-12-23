import {
  getNotificationAudioConfig,
  normalizeNotificationSoundValue,
  previewNotificationSound,
  resolveSoundSource,
  stopNotificationSoundPreview,
} from "@/features/notifications";
import { getGlobalAudioPlaybackService } from "@/shared/audio-playback-service";

const DEFAULT_INCOMING_CALL_SOUND = "ring:A";
const DEFAULT_OUTGOING_CALL_SOUND = "ring:B";
const OUTGOING_DIAL_TONE_ID = "call-outgoing:dial-tone";

let incomingRingGeneration = 0;
let outgoingDialGeneration = 0;

async function resolveCallSoundWithFallback(
  configuredSound: string,
  kind: "call-incoming" | "call-outgoing",
  fallbackSound: string,
): Promise<{ sound: string; source: string } | null> {
  const normalized = normalizeNotificationSoundValue(configuredSound, kind);
  for (const candidate of new Set([normalized, fallbackSound])) {
    const source = await resolveSoundSource(candidate);
    if (source) return { sound: candidate, source };
  }
  return null;
}

export async function startIncomingRingtone(): Promise<void> {
  const generation = ++incomingRingGeneration;
  outgoingDialGeneration += 1;
  stopNotificationSoundPreview();

  const config = getNotificationAudioConfig();
  if (!config.enabled || config.suppressedByPresence) return;
  if (config.onlyWhenUnfocused && document.hasFocus()) return;

  const resolved = await resolveCallSoundWithFallback(
    config.incomingCallSound,
    "call-incoming",
    DEFAULT_INCOMING_CALL_SOUND,
  );
  if (generation !== incomingRingGeneration || !resolved) return;

  await previewNotificationSound(resolved.sound, config.volume, { loop: true });
}

export async function startOutgoingDialTone(): Promise<void> {
  const generation = ++outgoingDialGeneration;
  incomingRingGeneration += 1;
  stopNotificationSoundPreview();

  const config = getNotificationAudioConfig();
  if (!config.enabled || config.suppressedByPresence) return;

  const resolved = await resolveCallSoundWithFallback(
    config.outgoingCallSound,
    "call-outgoing",
    DEFAULT_OUTGOING_CALL_SOUND,
  );
  if (generation !== outgoingDialGeneration || !resolved) return;

  await getGlobalAudioPlaybackService()
    .play({
      id: OUTGOING_DIAL_TONE_ID,
      source: resolved.source,
      volume: config.volume,
      loop: true,
    })
    .catch(() => undefined);
}

export function stopOutgoingDialTone(): void {
  outgoingDialGeneration += 1;
  if (!getGlobalAudioPlaybackService().isActive(OUTGOING_DIAL_TONE_ID)) return;
  stopNotificationSoundPreview();
}

export function stopCallSounds(): void {
  incomingRingGeneration += 1;
  outgoingDialGeneration += 1;
  stopNotificationSoundPreview();
}
