import { create } from "zustand";
import type { VoipScreenShareRuntime } from "@/core/types";

export interface NativeScreenShareRuntimeUpdate {
  session_id: string;
  generation: number;
  revision: number;
  runtime: VoipScreenShareRuntime | null;
}

export interface NativeActiveSpeakersUpdate {
  session_id: string;
  generation: number;
  revision: number;
  active_speakers: string[];
}

export interface NativeMediaRuntimeSeed extends NativeScreenShareRuntimeUpdate {
  active_speakers: string[];
}

interface NativeMediaRuntimeState {
  activeSessionId: string | null;
  activeSpeakers: NativeActiveSpeakersUpdate | null;
  screenShare: NativeScreenShareRuntimeUpdate | null;
  activateSession: (update: NativeMediaRuntimeSeed) => void;
  applyActiveSpeakers: (update: NativeActiveSpeakersUpdate) => void;
  applyScreenShareRuntime: (update: NativeScreenShareRuntimeUpdate) => void;
  clearSession: (sessionId?: string) => void;
}

function isNewerRuntimeUpdate(
  previous: { session_id: string; generation: number; revision: number } | null,
  next: { session_id: string; generation: number; revision: number },
): boolean {
  if (!previous || previous.session_id !== next.session_id) return true;
  return next.generation > previous.generation
    || (
      next.generation === previous.generation
      && next.revision > previous.revision
    );
}

export const useNativeMediaRuntimeStore = create<NativeMediaRuntimeState>(
  (set, get) => ({
    activeSessionId: null,
    activeSpeakers: null,
    screenShare: null,
    activateSession: (update) => {
      const ordering = {
        session_id: update.session_id,
        generation: update.generation,
        revision: update.revision,
      };
      set({
        activeSessionId: update.session_id,
        activeSpeakers: {
          ...ordering,
          active_speakers: update.active_speakers,
        },
        screenShare: {
          ...ordering,
          runtime: update.runtime,
        },
      });
    },
    applyActiveSpeakers: (update) => {
      if (get().activeSessionId !== update.session_id) return;
      if (!isNewerRuntimeUpdate(get().activeSpeakers, update)) return;
      set({ activeSpeakers: update });
    },
    applyScreenShareRuntime: (update) => {
      if (get().activeSessionId !== update.session_id) return;
      if (!isNewerRuntimeUpdate(get().screenShare, update)) return;
      set({ screenShare: update });
    },
    clearSession: (sessionId) => {
      const current = get().screenShare;
      const activeSessionId = get().activeSessionId;
      if (sessionId && activeSessionId !== sessionId) return;
      if (!current && !activeSessionId) return;
      set({ activeSessionId: null, activeSpeakers: null, screenShare: null });
    },
  }),
);

export function selectScreenShareRuntime(
  state: NativeMediaRuntimeState,
  sessionId: string | null,
): VoipScreenShareRuntime | null {
  return sessionId && state.screenShare?.session_id === sessionId
    ? state.screenShare.runtime
    : null;
}

export function selectNativeParticipantSpeaking(
  state: NativeMediaRuntimeState,
  sessionId: string | null,
  participantIdentity: string,
): boolean {
  return Boolean(
    sessionId
    && state.activeSpeakers?.session_id === sessionId
    && state.activeSpeakers.active_speakers.includes(participantIdentity)
  );
}

export function selectNativeParticipantIdentitiesSpeaking(
  state: NativeMediaRuntimeState,
  sessionId: string | null,
  participantIdentities: readonly string[],
): boolean {
  if (!sessionId || state.activeSpeakers?.session_id !== sessionId) {
    return false;
  }
  const speakers = state.activeSpeakers.active_speakers;
  return participantIdentities.some((identity) => speakers.includes(identity));
}
