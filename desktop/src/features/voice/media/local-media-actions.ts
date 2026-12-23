import type { Room } from "livekit-client";
import {
  SOURCE_AUDIO_UNAVAILABLE_MESSAGE,
  type VoiceLocalMediaController,
} from "./local-media";
import type { VoiceMediaPreferences } from "./publish-options";
import { withMediaTrackState } from "./publications";
import { getVoiceErrorMessage } from "../model/voice-errors";
import { resolveSessionLocalParticipantIdentity } from "../model/voice-participant-status";
import type {
  ScreenShareOptions,
  VoiceJoinState,
  VoiceSession,
} from "../model/voice-types";

type VoiceLocalMediaCommandController = Pick<
  VoiceLocalMediaController,
  "setCameraSharing" | "setScreenSharing" | "restartPublishedMediaWithPreferences"
>;

interface VoiceLocalMediaActionsOptions {
  localMedia: VoiceLocalMediaCommandController;
  getRoom: () => Room | null;
  getJoinState: () => VoiceJoinState;
  setJoinState: (joinState: VoiceJoinState) => void;
  readMediaPreferences: (clientId: string) => Promise<VoiceMediaPreferences>;
  isMicrophoneEnabled: (session: VoiceSession) => boolean;
  usesNativeScreenShare: (session: VoiceSession) => boolean;
  startNativeScreenShare: (
    sessionId: string,
    preferences: VoiceMediaPreferences,
    audioSourceId?: string,
    sourceReference?: string,
  ) => Promise<void>;
  stopNativeScreenShare: (sessionId: string) => Promise<void>;
}

export class VoiceLocalMediaActions {
  private screenShareOperation = 0;
  private mediaPreferencesRefreshInFlight = false;
  private mediaPreferencesRefreshQueued = false;

  constructor(private readonly options: VoiceLocalMediaActionsOptions) {}

  async restartActiveLocalMediaWithPreferences(): Promise<void> {
    if (this.mediaPreferencesRefreshInFlight) {
      this.mediaPreferencesRefreshQueued = true;
      return;
    }
    if (!this.options.getRoom()) return;
    const state = this.options.getJoinState();
    if (state.status !== "success") return;

    this.mediaPreferencesRefreshInFlight = true;
    const hadCamera = state.data.isCameraSharing;
    const hadScreen = state.data.isScreenSharing;

    if (hadCamera || hadScreen) {
      this.options.setJoinState({
        status: "success",
        data: {
          ...state.data,
          isCameraSharingPending: hadCamera,
          isScreenSharingPending: hadScreen,
          mediaError: null,
        },
      });
    }

    try {
      const preferences = await this.options.readMediaPreferences(
        state.data.clientId,
      );
      const room = this.options.getRoom();
      if (!room) return;

      const microphoneState = this.options.getJoinState();
      await this.options.localMedia.restartPublishedMediaWithPreferences({
        room,
        preferences,
        session: state.data,
        microphoneEnabled: this.options.isMicrophoneEnabled(
          microphoneState.status === "success"
            ? microphoneState.data
            : state.data,
        ),
      });

      const nextState = this.options.getJoinState();
      const nextRoom = this.options.getRoom();
      if (nextState.status === "success" && nextRoom) {
        this.options.setJoinState({
          status: "success",
          data: {
            ...withMediaTrackState(nextState.data, nextRoom),
            isCameraSharingPending: false,
            isScreenSharingPending: false,
            mediaError: null,
          },
        });
      }
    } catch (error) {
      const message = getVoiceErrorMessage(error);
      console.error("[voice] media-preferences:failure", { error: message });
      const nextState = this.options.getJoinState();
      if (nextState.status === "success") {
        this.options.setJoinState({
          status: "success",
          data: {
            ...nextState.data,
            isCameraSharingPending: false,
            isScreenSharingPending: false,
            mediaError: message,
          },
        });
      }
    } finally {
      this.mediaPreferencesRefreshInFlight = false;
      if (this.mediaPreferencesRefreshQueued) {
        this.mediaPreferencesRefreshQueued = false;
        void this.restartActiveLocalMediaWithPreferences();
      }
    }
  }

  async setCameraSharing(enabled: boolean): Promise<void> {
    const state = this.options.getJoinState();
    const room = this.options.getRoom();
    if (state.status !== "success" || !room) return;
    if (state.data.isCameraSharingPending) return;
    if (state.data.isCameraSharing === enabled) return;

    this.options.setJoinState({
      status: "success",
      data: {
        ...state.data,
        isCameraSharingPending: true,
        mediaError: null,
      },
    });

    try {
      const mediaPreferences = await this.options.readMediaPreferences(
        state.data.clientId,
      );
      await this.options.localMedia.setCameraSharing(enabled, {
        room,
        preferences: mediaPreferences,
        session: state.data,
      });
    } catch (error) {
      const message = getVoiceErrorMessage(error);
      console.error("[voice] camera:failure", {
        error: message,
      });
      const failureState = this.options.getJoinState();
      if (failureState.status === "success") {
        this.options.setJoinState({
          status: "success",
          data: {
            ...failureState.data,
            isCameraSharingPending: false,
            mediaError: message,
          },
        });
      }
      return;
    }

    const nextState = this.options.getJoinState();
    if (nextState.status !== "success" || this.options.getRoom() !== room)
      return;
    this.options.setJoinState({
      status: "success",
      data: {
        ...withMediaTrackState(nextState.data, room),
        isCameraSharingPending: false,
        mediaError: null,
      },
    });
  }

  async setScreenSharing(
    enabled: boolean,
    options?: ScreenShareOptions,
  ): Promise<void> {
    if (enabled) options?.signal?.throwIfAborted();
    const state = this.options.getJoinState();
    if (state.status !== "success") {
      if (enabled) throw new Error("Join a voice session before sharing your screen.");
      return;
    }
    const native = this.options.usesNativeScreenShare(state.data);
    if (state.data.isScreenSharingPending && (enabled || !native)) {
      if (enabled) throw new Error("Screen sharing is already starting or stopping.");
      return;
    }
    if (
      !state.data.isScreenSharingPending
      && state.data.isScreenSharing === enabled
      && !(enabled && native && options?.replace)
    ) {
      return;
    }

    if (native) {
      await this.setNativeScreenSharing(state.data, enabled, ++this.screenShareOperation, options);
      return;
    }

    const room = this.options.getRoom();
    if (!room) {
      if (enabled) throw new Error("The voice media session is unavailable. Rejoin before sharing your screen.");
      return;
    }

    this.options.setJoinState({
      status: "success",
      data: {
        ...state.data,
        isScreenSharingPending: true,
        mediaError: null,
      },
    });

    let sourceAudioUnavailable = false;
    try {
      const mediaPreferences = await this.options.readMediaPreferences(
        state.data.clientId,
      );
      ({ sourceAudioUnavailable } =
        await this.options.localMedia.setScreenSharing(enabled, options, {
          room,
          preferences: mediaPreferences,
          session: state.data,
        }));
    } catch (error) {
      const message = getVoiceErrorMessage(error);
      console.error("[voice] screen-share:failure", {
        error: message,
      });
      const failureState = this.options.getJoinState();
      if (failureState.status === "success" && failureState.data.sessionId === state.data.sessionId) {
        this.options.setJoinState({
          status: "success",
          data: {
            ...failureState.data,
            isScreenSharingPending: false,
            mediaError: message,
          },
        });
      }
      if (enabled || options?.signal) throw error;
      return;
    }

    const nextState = this.options.getJoinState();
    if (nextState.status !== "success" || this.options.getRoom() !== room)
      return;
    this.options.setJoinState({
      status: "success",
      data: {
        ...withMediaTrackState(nextState.data, room),
        isScreenSharingPending: false,
        mediaError: sourceAudioUnavailable
          ? SOURCE_AUDIO_UNAVAILABLE_MESSAGE
          : null,
      },
    });
  }

  private async setNativeScreenSharing(
    session: VoiceSession,
    enabled: boolean,
    operation: number,
    options?: ScreenShareOptions,
  ): Promise<void> {
    const cancel = () => {
      const current = this.options.getJoinState();
      if (operation === this.screenShareOperation && current.status === "success" &&
        current.data.sessionId === session.sessionId) {
        void this.setScreenSharing(false);
      }
    };
    if (enabled) options?.signal?.addEventListener("abort", cancel, { once: true });
    this.options.setJoinState({
      status: "success",
      data: {
        ...session,
        isScreenSharingPending: true,
        mediaError: null,
      },
    });

    try {
      if (enabled) {
        const preferences = await this.options.readMediaPreferences(
          session.clientId,
        );
        this.assertScreenShareOperation(session, operation);
        await this.options.startNativeScreenShare(
          session.sessionId,
          preferences,
          options?.audioMode === "application"
            ? options.applicationAudioStreamId
            : undefined,
          options?.nativeSourceReference,
        );
      } else {
        await this.options.stopNativeScreenShare(session.sessionId);
      }
    } catch (error) {
      const message = getVoiceErrorMessage(error);
      const selectionCancelled = message.includes("Screen selection was cancelled");
      const stoppedFromPicker = message.includes("Screen sharing was stopped.");
      if (!selectionCancelled && !stoppedFromPicker) {
        console.error("[voice] native-screen-share:failure", { error: message });
      }
      const failureState = this.options.getJoinState();
      if (
        this.screenShareOperation === operation &&
        failureState.status === "success" &&
        failureState.data.sessionId === session.sessionId
      ) {
        if (stoppedFromPicker) {
          this.options.setJoinState({
            status: "success",
            data: {
              ...clearLocalNativeScreenShareMedia(failureState.data),
              isScreenSharing: false,
              isScreenSharingPending: false,
              mediaError: null,
            },
          });
        } else {
          this.options.setJoinState({
            status: "success",
            data: {
              ...failureState.data,
              isScreenSharingPending: false,
              mediaError: selectionCancelled ? null : message,
            },
          });
        }
      }
      if (enabled || options?.signal) throw error;
      return;
    } finally {
      options?.signal?.removeEventListener("abort", cancel);
    }

    const nextState = this.options.getJoinState();
    if (
      this.screenShareOperation !== operation ||
      nextState.status !== "success" ||
      nextState.data.sessionId !== session.sessionId
    ) {
      if (enabled) throw new Error("Screen sharing was cancelled or the voice session changed.");
      return;
    }
    const nextMediaState = enabled
      ? nextState.data
      : clearLocalNativeScreenShareMedia(nextState.data);
    this.options.setJoinState({
      status: "success",
      data: {
        ...nextMediaState,
        isScreenSharing: enabled,
        isScreenSharingPending: false,
        mediaError: null,
      },
    });
  }

  private assertScreenShareOperation(session: VoiceSession, operation: number): void {
    const current = this.options.getJoinState();
    if (operation !== this.screenShareOperation || current.status !== "success" ||
      current.data.sessionId !== session.sessionId) {
      throw new Error("Screen sharing was cancelled or the voice session changed.");
    }
  }
}

function clearLocalNativeScreenShareMedia(session: VoiceSession): VoiceSession {
  const localIdentity = resolveSessionLocalParticipantIdentity(session);
  const videoPublications = localIdentity
    ? (session.videoPublications ?? []).filter(
        (publication) =>
          !(
            publication.participantIdentity === localIdentity
            && publication.source === "screen_share"
          ),
      )
    : session.videoPublications;
  const videoTracks = (session.videoTracks ?? []).filter(
    (track) =>
      !(
        track.native
        && track.local
        && track.source === "screen_share"
      ),
  );
  return {
    ...session,
    videoPublications,
    videoTracks,
  };
}
