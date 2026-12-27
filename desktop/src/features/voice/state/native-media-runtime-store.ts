import { create } from "zustand";
import type { VoipScreenShareRuntime } from "@/core/types";
import {
  INITIAL_SCREEN_SHARE_PERFORMANCE_STATE,
  advanceScreenSharePerformance,
  dismissScreenSharePerformanceWarningState,
  type ScreenSharePerformanceState,
  type ScreenSharePerformanceWarning,
} from "../model/screen-share-performance";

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
  screenSharePerformance: ScreenSharePerformanceState;
  activateSession: (update: NativeMediaRuntimeSeed) => void;
  applyActiveSpeakers: (update: NativeActiveSpeakersUpdate) => void;
  applyScreenShareRuntime: (update: NativeScreenShareRuntimeUpdate) => void;
  dismissScreenSharePerformanceWarning: () => void;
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
    screenSharePerformance: INITIAL_SCREEN_SHARE_PERFORMANCE_STATE,
    activateSession: (update) => {
      const ordering = {
        session_id: update.session_id,
        generation: update.generation,
        revision: update.revision,
      };
      const screenShare: NativeScreenShareRuntimeUpdate = {
        ...ordering,
        runtime: update.runtime,
      };
      set({
        activeSessionId: update.session_id,
        activeSpeakers: {
          ...ordering,
          active_speakers: update.active_speakers,
        },
        screenShare,
        screenSharePerformance: advanceScreenSharePerformance(
          INITIAL_SCREEN_SHARE_PERFORMANCE_STATE,
          screenShare,
          Date.now(),
        ),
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
      const nextPerformance = advanceScreenSharePerformance(
        get().screenSharePerformance,
        update,
        Date.now(),
      );
      set({
        screenShare: update,
        screenSharePerformance: nextPerformance,
      });
    },
    dismissScreenSharePerformanceWarning: () => {
      const current = get().screenSharePerformance;
      const next = dismissScreenSharePerformanceWarningState(current);
      if (next === current) return;
      set({ screenSharePerformance: next });
    },
    clearSession: (sessionId) => {
      const current = get().screenShare;
      const activeSessionId = get().activeSessionId;
      if (sessionId && activeSessionId !== sessionId) return;
      if (
        !current
        && !activeSessionId
        && get().screenSharePerformance === INITIAL_SCREEN_SHARE_PERFORMANCE_STATE
      ) {
        return;
      }
      set({
        activeSessionId: null,
        activeSpeakers: null,
        screenShare: null,
        screenSharePerformance: INITIAL_SCREEN_SHARE_PERFORMANCE_STATE,
      });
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

export function selectScreenSharePerformanceBottleneck(
  state: NativeMediaRuntimeState,
  sessionId: string | null,
): ScreenSharePerformanceWarning | null {
  if (
    !sessionId
    || state.activeSessionId !== sessionId
    || state.screenShare?.session_id !== sessionId
    || state.screenShare.runtime === null
  ) {
    return null;
  }
  const warning = state.screenSharePerformance.warning;
  if (!warning || warning.sessionId !== sessionId) {
    return null;
  }
  return warning;
}

export function selectScreenSharePerformanceWarning(
  state: NativeMediaRuntimeState,
  sessionId: string | null,
): ScreenSharePerformanceWarning | null {
  const bottleneck = selectScreenSharePerformanceBottleneck(state, sessionId);
  if (!bottleneck || bottleneck.dismissed) {
    return null;
  }
  return bottleneck;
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
