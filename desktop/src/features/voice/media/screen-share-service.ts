import type { LocalTrack, Room, TrackPublishOptions } from "livekit-client";
import { AudioPresets, Track, createLocalTracks } from "livekit-client";
import {
  prepareApplicationAudioCapture,
  releaseApplicationAudioCapture,
  restoreApplicationAudioDefaultSource,
} from "@/core/platform/application-audio";
import { getAudioInputDeviceConstraint } from "@/shared/audio-device-service";
import { getScreenCapturePlatform } from "./screen-capture-platform";
import {
  localAudioPublicationsDebugDetails,
  localMediaTrackDebugDetails,
  logVoiceDebug,
} from "../model/voice-debug";
import { getVoiceErrorMessage } from "../model/voice-errors";
import type { ScreenShareOptions } from "../model/voice-types";

export const SOURCE_AUDIO_UNAVAILABLE_MESSAGE =
  "Source audio was requested, but this platform or source did not provide an audio track. Use Input device audio instead.";

const SCREEN_SHARE_AUDIO_PUBLISH_OPTIONS = {
  audioPreset: AudioPresets.musicHighQualityStereo,
  dtx: false,
  red: false,
  forceStereo: true,
} satisfies TrackPublishOptions;

let screenShareInputAudioTrack: LocalTrack | null = null;

export async function prepareScreenShareDisplayMedia(
  options: ScreenShareOptions,
): Promise<void> {
  await (await getScreenCapturePlatform()).prepareDisplayMedia(options);
}

export async function releaseScreenShareInputAudioTrack(
  room: Room | null = null,
): Promise<void> {
  const track = screenShareInputAudioTrack;
  screenShareInputAudioTrack = null;
  if (!track) {
    await releaseApplicationAudioCapture().catch(() => undefined);
    return;
  }
  if (room) {
    await room.localParticipant
      .unpublishTrack(track, true)
      .catch(() => undefined);
  }
  track.stop();
  await releaseApplicationAudioCapture().catch(() => undefined);
}

async function findApplicationAudioInputDeviceId(options: {
  sourceName: string;
  sourceDescription: string;
}): Promise<string> {
  const needles = [options.sourceName, options.sourceDescription]
    .map((value) => value.toLowerCase())
    .filter(Boolean);
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const device = devices.find((candidate) => {
      if (candidate.kind !== "audioinput") return false;
      const label = candidate.label.toLowerCase();
      return needles.some((needle) => label.includes(needle));
    });
    if (device?.deviceId) return device.deviceId;
    await new Promise((resolve) => window.setTimeout(resolve, 150));
  }
  throw new Error("Prepared application audio source was not visible to Electron");
}

async function resolveApplicationAudioInputDeviceId(options: {
  sourceName: string;
  sourceDescription: string;
  useDefaultDevice: boolean;
}): Promise<string | null> {
  try {
    return await findApplicationAudioInputDeviceId(options);
  } catch (error) {
    if (!options.useDefaultDevice) throw error;
    console.warn("[voice] screen-share:application-audio:using-default", {
      error: getVoiceErrorMessage(error),
      sourceName: options.sourceName,
      sourceDescription: options.sourceDescription,
    });
    return null;
  }
}

export async function publishScreenShareInputAudioTrack(
  room: Room | null,
  options: ScreenShareOptions,
): Promise<void> {
  if (
    !room ||
    (options.audioMode !== "input" && options.audioMode !== "application")
  ) {
    return;
  }

  await releaseScreenShareInputAudioTrack(room);
  const preparedApplicationAudio =
    options.audioMode === "application"
      ? await prepareApplicationAudioCapture({
          streamId: options.applicationAudioStreamId ?? "",
        })
      : null;
  let tracks: LocalTrack[] = [];
  try {
    const deviceId = preparedApplicationAudio
      ? await resolveApplicationAudioInputDeviceId(preparedApplicationAudio)
      : getAudioInputDeviceConstraint(options.audioInputDeviceId);
    try {
      tracks = await createLocalTracks({
        audio: {
          ...(deviceId ? { deviceId } : {}),
          autoGainControl: false,
          echoCancellation: false,
          noiseSuppression: false,
          voiceIsolation: false,
        },
        video: false,
      });
    } finally {
      if (preparedApplicationAudio?.useDefaultDevice) {
        await restoreApplicationAudioDefaultSource().catch(() => undefined);
      }
    }
    const track = tracks.find((candidate) => candidate.kind === Track.Kind.Audio);
    if (!track) {
      throw new Error("Selected screen-share audio input did not produce audio");
    }
    screenShareInputAudioTrack = track;
    await room.localParticipant.publishTrack(track, {
      ...SCREEN_SHARE_AUDIO_PUBLISH_OPTIONS,
      source: Track.Source.ScreenShareAudio,
      stream: "screen_share",
    });
    logVoiceDebug("[voice] screen-share:input-audio:published", {
      audioMode: options.audioMode,
      audioInputDeviceId: options.audioInputDeviceId ?? null,
      applicationAudioStreamId: options.applicationAudioStreamId ?? null,
      mediaTrack: localMediaTrackDebugDetails(track),
      localAudioPublications: localAudioPublicationsDebugDetails(room),
    });
  } catch (error) {
    if (screenShareInputAudioTrack) {
      await releaseScreenShareInputAudioTrack(room);
    } else {
      for (const track of tracks) {
        track.stop();
      }
      if (preparedApplicationAudio) {
        await releaseApplicationAudioCapture().catch(() => undefined);
      }
    }
    throw error;
  }
}
