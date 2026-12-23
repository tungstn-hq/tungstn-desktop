import type { Room } from "livekit-client";
import { requestCameraAccess } from "@/core/platform/permissions";
import {
  createCameraCaptureOptions,
  createPreferredAudioCaptureOptions,
  createScreenShareCaptureOptions,
} from "./devices";
import {
  createCameraPublishOptionsForState,
  createScreenSharePublishOptionsForState,
  type VoiceMediaPreferences,
} from "./publish-options";
import {
  SOURCE_AUDIO_UNAVAILABLE_MESSAGE,
  prepareScreenShareDisplayMedia,
  publishScreenShareInputAudioTrack,
  releaseScreenShareInputAudioTrack,
} from "./screen-share-service";
import {
  hasPublishedScreenShareAudio,
  localAudioPublicationsDebugDetails,
  logVoiceDebug,
} from "../model/voice-debug";
import type { ScreenShareOptions, VoiceSession } from "../model/voice-types";

export { SOURCE_AUDIO_UNAVAILABLE_MESSAGE };

interface LocalMediaOptions {
  room: Room;
  preferences: VoiceMediaPreferences;
  session: VoiceSession;
}

export class VoiceLocalMediaController {
  private activeScreenShareOptions: ScreenShareOptions | null = null;

  clearScreenShareOptions(): void {
    this.activeScreenShareOptions = null;
  }

  async releaseScreenShareInputAudio(room: Room | null): Promise<void> {
    await releaseScreenShareInputAudioTrack(room);
    this.clearScreenShareOptions();
  }

  async setCameraSharing(
    enabled: boolean,
    options: LocalMediaOptions,
  ): Promise<void> {
    const { room, preferences, session } = options;
    if (enabled) await requestCameraAccess();
    const publishOptions = createCameraPublishOptionsForState(
      preferences,
      session,
    );
    await room.localParticipant.setCameraEnabled(
      enabled,
      createCameraCaptureOptions(preferences),
      publishOptions,
    );
  }

  async setScreenSharing(
    enabled: boolean,
    screenOptions: ScreenShareOptions | undefined,
    options: LocalMediaOptions,
  ): Promise<{ sourceAudioUnavailable: boolean }> {
    const { room, preferences, session } = options;
    const sourceAudioRequested = screenOptions?.audioMode === "system";
    const publishOptions = createScreenSharePublishOptionsForState(
      preferences,
      session,
      screenOptions?.displaySourceFramerate,
    );

    try {
      if (!enabled) {
        await this.releaseScreenShareInputAudio(room);
        await room.localParticipant.setScreenShareEnabled(
          false,
          createScreenShareCaptureOptions(preferences, screenOptions),
          publishOptions,
        );
        return { sourceAudioUnavailable: false };
      }

      await prepareScreenShareDisplayMedia(screenOptions ?? {});
      const captureOptions = createScreenShareCaptureOptions(
        preferences,
        screenOptions,
      );
      await room.localParticipant.setScreenShareEnabled(
        true,
        captureOptions,
        publishOptions,
      );
      logVoiceDebug("[voice] screen-share:enabled", {
        audioMode: screenOptions?.audioMode ?? null,
        audioInputDeviceId: screenOptions?.audioInputDeviceId ?? null,
        displaySourceId: screenOptions?.displaySourceId ?? null,
        displaySourceAppBundleId:
          screenOptions?.displaySourceAppBundleId ?? null,
        captureOptions,
        publishOptions,
        localAudioPublications: localAudioPublicationsDebugDetails(room),
      });

      const sourceAudioUnavailable =
        sourceAudioRequested && !hasPublishedScreenShareAudio(room);
      if (sourceAudioUnavailable) {
        console.warn("[voice] screen-share:source-audio-unavailable", {
          captureOptions,
          localAudioPublications: localAudioPublicationsDebugDetails(room),
        });
      }
      await publishScreenShareInputAudioTrack(room, screenOptions ?? {});
      this.activeScreenShareOptions = screenOptions ? { ...screenOptions } : null;
      return { sourceAudioUnavailable };
    } catch (error) {
      if (enabled) {
        await this.releaseScreenShareInputAudio(room);
        await room.localParticipant
          .setScreenShareEnabled(false)
          .catch(() => undefined);
      }
      throw error;
    }
  }

  async restartPublishedMediaWithPreferences(
    options: Omit<LocalMediaOptions, "e2eeWorker"> & {
      microphoneEnabled: boolean;
    },
  ): Promise<void> {
    const {
      room,
      preferences,
      session,
      microphoneEnabled,
    } = options;

    if (session.isCameraSharing) {
      const publishOptions = createCameraPublishOptionsForState(
        preferences,
        session,
      );
      await room.localParticipant.setCameraEnabled(false);
      await room.localParticipant.setCameraEnabled(
        true,
        createCameraCaptureOptions(preferences),
        publishOptions,
      );
    }

    if (session.isScreenSharing) {
      const publishOptions = createScreenSharePublishOptionsForState(
        preferences,
        session,
        this.activeScreenShareOptions?.displaySourceFramerate,
      );
      await room.localParticipant.setScreenShareEnabled(false);
      await room.localParticipant.setScreenShareEnabled(
        true,
        createScreenShareCaptureOptions(
          preferences,
          this.activeScreenShareOptions ?? undefined,
        ),
        publishOptions,
      );
      logVoiceDebug("[voice] screen-share:restarted", {
        publishOptions,
      });
    }

    await room.localParticipant.setMicrophoneEnabled(
      microphoneEnabled,
      createPreferredAudioCaptureOptions(preferences),
    );
  }
}
