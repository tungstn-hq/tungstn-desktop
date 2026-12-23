import { useRef, useState } from "react";
import { toast } from "sonner";
import { useShallow } from "zustand/react/shallow";
import type { VoiceParticipantMenuContext } from "@/components/user-context-menu";
import {
  soundboardAudioEngine,
  useSoundboardAudioPreferenceStore,
} from "@/features/soundboard";
import {
  groupVoiceParticipantsByUser,
  selectResolvedParticipantIdentities,
} from "@/shared/matrix-participant-identity";
import { applyRemoteParticipantAudioPreference } from "../media/remote-audio-playback";
import {
  deriveVoiceParticipantStatus,
  resolveLocalVoiceAudioState,
  resolveSessionLocalParticipantIdentity,
  type VoiceParticipantLiveMediaKind,
} from "../model/voice-participant-status";
import {
  selectRemoteParticipantAudioPreference,
  selectRemoteParticipantCaptureAudioPreference,
  useRemoteParticipantAudioPreferenceStore,
} from "../state/remote-participant-audio-preferences";
import { useVoiceStore } from "../state/voice-store";

export interface UseVoiceParticipantMenuContextOptions {
  clientId: string;
  userId: string;
  ownUserId: string | null;
  roomId?: string | null;
  requireRoomMatch?: boolean;
  enabled?: boolean;
}

interface ActiveVoiceParticipantSnapshot {
  isSelf: boolean;
  isMuted: boolean;
  isDeafened: boolean;
  hasCaptureAudio: boolean;
  captureAudioSourceKind: VoiceParticipantLiveMediaKind | null;
  identitiesKey: string;
}

export function useVoiceParticipantMenuContext({
  clientId,
  userId,
  ownUserId,
  roomId = null,
  requireRoomMatch = false,
  enabled = true,
}: UseVoiceParticipantMenuContextOptions): VoiceParticipantMenuContext | undefined {
  const [selfVoiceActionPending, setSelfVoiceActionPending] = useState(false);
  const selfVoiceActionPendingRef = useRef(false);

  const participant = useVoiceStore(
    useShallow((state): ActiveVoiceParticipantSnapshot | null => {
      if (!enabled || state.joinState.status !== "success") return null;
      const session = state.joinState.data;
      if (session.clientId !== clientId) return null;
      if (requireRoomMatch && (!roomId || session.roomId !== roomId)) return null;

      const isSelf = ownUserId !== null && ownUserId === userId;
      const knownUserIds = ownUserId && ownUserId !== userId
        ? [userId, ownUserId]
        : [userId];
      const resolvedIdentities = selectResolvedParticipantIdentities(
        session.participants,
        session.participantUserIds,
      );
      const grouped = groupVoiceParticipantsByUser(
        resolvedIdentities,
        session.participantUserIds,
        knownUserIds,
      );
      const matched = grouped.find((entry) => entry.userId === userId);
      if (!matched && !isSelf) return null;

      const identities = matched?.identities ?? [];
      if (isSelf) {
        const localAudio = resolveLocalVoiceAudioState(session);
        return {
          isSelf: true,
          isMuted: localAudio.isMuted,
          isDeafened: localAudio.isDeafened,
          hasCaptureAudio: false,
          captureAudioSourceKind: null,
          identitiesKey: identities.join("\0"),
        };
      }

      const status = deriveVoiceParticipantStatus({
        userId,
        identities,
        isSelf: false,
        hasLiveAudioContext: true,
        session: {
          ...session,
          localParticipantIdentity: resolveSessionLocalParticipantIdentity(session),
        },
        knownUserIds,
      });
      return {
        isSelf: false,
        isMuted: status.isMuted,
        isDeafened: status.isDeafened,
        hasCaptureAudio: status.hasCaptureAudio,
        captureAudioSourceKind: status.captureAudioSourceKind,
        identitiesKey: identities.join("\0"),
      };
    }),
  );

  const setVolumePercent = useRemoteParticipantAudioPreferenceStore(
    (state) => state.setVolumePercent,
  );
  const setRemoteMuted = useRemoteParticipantAudioPreferenceStore(
    (state) => state.setMuted,
  );
  const setCaptureVolumePercent = useRemoteParticipantAudioPreferenceStore(
    (state) => state.setCaptureVolumePercent,
  );
  const setCaptureMuted = useRemoteParticipantAudioPreferenceStore(
    (state) => state.setCaptureMuted,
  );
  const voicePreference = useRemoteParticipantAudioPreferenceStore((state) =>
    selectRemoteParticipantAudioPreference(state, clientId, userId),
  );
  const capturePreference = useRemoteParticipantAudioPreferenceStore((state) =>
    selectRemoteParticipantCaptureAudioPreference(state, clientId, userId),
  );
  const soundboardMuted = useSoundboardAudioPreferenceStore((state) =>
    state.isSenderMuted(clientId, userId),
  );
  const setSoundboardSenderMuted = useSoundboardAudioPreferenceStore(
    (state) => state.setSenderMuted,
  );

  if (!participant) return undefined;

  const runSelfVoiceAction = async (action: () => Promise<void>) => {
    if (selfVoiceActionPendingRef.current) return;
    selfVoiceActionPendingRef.current = true;
    setSelfVoiceActionPending(true);
    try {
      await action();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      selfVoiceActionPendingRef.current = false;
      setSelfVoiceActionPending(false);
    }
  };

  if (participant.isSelf) {
    return {
      kind: "self",
      available: true,
      disabled: selfVoiceActionPending,
      muted: participant.isMuted,
      deafened: participant.isDeafened,
      setMuted: (muted) => {
        void runSelfVoiceAction(() => useVoiceStore.getState().setMuted(muted));
      },
      setDeafened: (deafened) => {
        void runSelfVoiceAction(() => useVoiceStore.getState().setDeafened(deafened));
      },
    };
  }

  const identities = participant.identitiesKey
    ? participant.identitiesKey.split("\0")
    : [];
  const applyRemotePreference = () => {
    applyRemoteParticipantAudioPreference(clientId, userId, identities);
  };

  return {
    kind: "remote",
    available: true,
    muted: voicePreference.muted,
    volumePercent: voicePreference.volumePercent,
    setMuted: (muted) => {
      setRemoteMuted(clientId, userId, muted);
      applyRemotePreference();
    },
    setVolumePercent: (volumePercent) => {
      setVolumePercent(clientId, userId, volumePercent);
      applyRemotePreference();
    },
    soundboardMuted,
    onSetSoundboardMuted: (muted) => {
      setSoundboardSenderMuted(clientId, userId, muted);
      if (muted) {
        soundboardAudioEngine.stopSender(userId);
      }
    },
    captureAudio: participant.hasCaptureAudio
      ? {
          available: true,
          muted: capturePreference.muted,
          volumePercent: capturePreference.volumePercent,
          sourceKind: participant.captureAudioSourceKind,
          setMuted: (muted) => {
            setCaptureMuted(clientId, userId, muted);
            applyRemotePreference();
          },
          setVolumePercent: (volumePercent) => {
            setCaptureVolumePercent(clientId, userId, volumePercent);
            applyRemotePreference();
          },
        }
      : undefined,
  };
}
