import { create, type StoreApi, type UseBoundStore } from "zustand";
import {
  createJSONStorage,
  persist,
  type StateStorage,
} from "zustand/middleware";
import { getSafeLocalStorage } from "@/stores/persist-storage";

export const DEFAULT_REMOTE_PARTICIPANT_AUDIO_PREFERENCE = Object.freeze({
  volumePercent: 100,
  muted: false,
});

export interface RemoteParticipantAudioPreference {
  volumePercent: number;
  muted: boolean;
}

export type RemoteParticipantAudioPreferencesByAccount = Record<
  string,
  Record<string, RemoteParticipantAudioPreference>
>;

export interface RemoteParticipantAudioPreferenceState {
  preferencesByAccount: RemoteParticipantAudioPreferencesByAccount;
  capturePreferencesByAccount: RemoteParticipantAudioPreferencesByAccount;
  hasHydrated: boolean;
  setVolumePercent: (clientId: string, userId: string, volumePercent: number) => void;
  setMuted: (clientId: string, userId: string, muted: boolean) => void;
  setCaptureVolumePercent: (clientId: string, userId: string, volumePercent: number) => void;
  setCaptureMuted: (clientId: string, userId: string, muted: boolean) => void;
  setHasHydrated: (hasHydrated: boolean) => void;
}

export function clampRemoteParticipantVolumePercent(value: number): number {
  if (!Number.isFinite(value)) return 100;
  return Math.min(100, Math.max(0, Math.round(value)));
}

export function remoteParticipantVolumeToMediaVolume(volumePercent: number): number {
  return clampRemoteParticipantVolumePercent(volumePercent) / 100;
}

export function selectRemoteParticipantAudioPreference(
  state: Pick<RemoteParticipantAudioPreferenceState, "preferencesByAccount">,
  clientId: string,
  userId: string,
): RemoteParticipantAudioPreference {
  return state.preferencesByAccount[clientId]?.[userId]
    ?? DEFAULT_REMOTE_PARTICIPANT_AUDIO_PREFERENCE;
}

export function selectRemoteParticipantCaptureAudioPreference(
  state: Pick<RemoteParticipantAudioPreferenceState, "capturePreferencesByAccount">,
  clientId: string,
  userId: string,
): RemoteParticipantAudioPreference {
  return state.capturePreferencesByAccount[clientId]?.[userId]
    ?? DEFAULT_REMOTE_PARTICIPANT_AUDIO_PREFERENCE;
}

export function selectMutedRemoteParticipantUserIds(
  state: Pick<RemoteParticipantAudioPreferenceState, "preferencesByAccount">,
  clientId: string,
): string[] {
  const byUserId = state.preferencesByAccount[clientId];
  if (!byUserId) return [];
  return Object.entries(byUserId)
    .filter(([, preference]) => preference.muted)
    .map(([userId]) => userId);
}

export function selectMutedRemoteParticipantCaptureAudioUserIds(
  state: Pick<RemoteParticipantAudioPreferenceState, "capturePreferencesByAccount">,
  clientId: string,
): string[] {
  const byUserId = state.capturePreferencesByAccount[clientId];
  if (!byUserId) return [];
  return Object.entries(byUserId)
    .filter(([, preference]) => preference.muted)
    .map(([userId]) => userId);
}

function normalizePreference(value: unknown): RemoteParticipantAudioPreference | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Partial<RemoteParticipantAudioPreference>;
  return {
    volumePercent: clampRemoteParticipantVolumePercent(
      typeof candidate.volumePercent === "number" ? candidate.volumePercent : 100,
    ),
    muted: candidate.muted === true,
  };
}

function normalizePreferencesByAccount(value: unknown): RemoteParticipantAudioPreferencesByAccount {
  if (!value || typeof value !== "object") return {};
  const normalized: RemoteParticipantAudioPreferencesByAccount = {};
  for (const [clientId, preferences] of Object.entries(value)) {
    if (!preferences || typeof preferences !== "object") continue;
    const byUserId: Record<string, RemoteParticipantAudioPreference> = {};
    for (const [userId, rawPreference] of Object.entries(preferences)) {
      const preference = normalizePreference(rawPreference);
      if (!preference) continue;
      if (
        preference.volumePercent === DEFAULT_REMOTE_PARTICIPANT_AUDIO_PREFERENCE.volumePercent
        && preference.muted === DEFAULT_REMOTE_PARTICIPANT_AUDIO_PREFERENCE.muted
      ) {
        continue;
      }
      byUserId[userId] = preference;
    }
    if (Object.keys(byUserId).length > 0) normalized[clientId] = byUserId;
  }
  return normalized;
}

function updatePreferencesMap(
  currentMap: RemoteParticipantAudioPreferencesByAccount,
  clientId: string,
  userId: string,
  update: (current: RemoteParticipantAudioPreference) => RemoteParticipantAudioPreference,
): RemoteParticipantAudioPreferencesByAccount {
  const current = currentMap[clientId]?.[userId]
    ?? DEFAULT_REMOTE_PARTICIPANT_AUDIO_PREFERENCE;
  const nextPreference = update(current);
  const nextByUserId = { ...(currentMap[clientId] ?? {}) };
  if (
    nextPreference.volumePercent === DEFAULT_REMOTE_PARTICIPANT_AUDIO_PREFERENCE.volumePercent
    && nextPreference.muted === DEFAULT_REMOTE_PARTICIPANT_AUDIO_PREFERENCE.muted
  ) {
    delete nextByUserId[userId];
  } else {
    nextByUserId[userId] = nextPreference;
  }

  const nextMap = { ...currentMap };
  if (Object.keys(nextByUserId).length === 0) {
    delete nextMap[clientId];
  } else {
    nextMap[clientId] = nextByUserId;
  }
  return nextMap;
}

export type RemoteParticipantAudioPreferenceStore = UseBoundStore<
  StoreApi<RemoteParticipantAudioPreferenceState>
>;

export function createRemoteParticipantAudioPreferenceStore(
  storage: StateStorage = getSafeLocalStorage(),
): RemoteParticipantAudioPreferenceStore {
  return create<RemoteParticipantAudioPreferenceState>()(
    persist(
      (set) => ({
        preferencesByAccount: {},
        capturePreferencesByAccount: {},
        hasHydrated: false,
        setVolumePercent: (clientId, userId, volumePercent) =>
          set((state) => ({
            preferencesByAccount: updatePreferencesMap(
              state.preferencesByAccount,
              clientId,
              userId,
              (current) => ({
                ...current,
                volumePercent: clampRemoteParticipantVolumePercent(volumePercent),
              }),
            ),
          })),
        setMuted: (clientId, userId, muted) =>
          set((state) => ({
            preferencesByAccount: updatePreferencesMap(
              state.preferencesByAccount,
              clientId,
              userId,
              (current) => ({
                ...current,
                muted,
              }),
            ),
          })),
        setCaptureVolumePercent: (clientId, userId, volumePercent) =>
          set((state) => ({
            capturePreferencesByAccount: updatePreferencesMap(
              state.capturePreferencesByAccount,
              clientId,
              userId,
              (current) => ({
                ...current,
                volumePercent: clampRemoteParticipantVolumePercent(volumePercent),
              }),
            ),
          })),
        setCaptureMuted: (clientId, userId, muted) =>
          set((state) => ({
            capturePreferencesByAccount: updatePreferencesMap(
              state.capturePreferencesByAccount,
              clientId,
              userId,
              (current) => ({
                ...current,
                muted,
              }),
            ),
          })),
        setHasHydrated: (hasHydrated) => set({ hasHydrated }),
      }),
      {
        name: "voice-remote-participant-audio-preferences",
        version: 2,
        storage: createJSONStorage(() => storage),
        partialize: (state) => ({
          preferencesByAccount: state.preferencesByAccount,
          capturePreferencesByAccount: state.capturePreferencesByAccount,
        }),
        migrate: (persistedState) => {
          const candidate = persistedState && typeof persistedState === "object"
            ? persistedState as {
              preferencesByAccount?: unknown;
              capturePreferencesByAccount?: unknown;
              preferences?: unknown;
            }
            : {};
          return {
            preferencesByAccount: normalizePreferencesByAccount(
              candidate.preferencesByAccount ?? candidate.preferences,
            ),
            capturePreferencesByAccount: normalizePreferencesByAccount(
              candidate.capturePreferencesByAccount,
            ),
            hasHydrated: false,
          };
        },
        merge: (persistedState, currentState) => {
          const candidate = persistedState as {
            preferencesByAccount?: unknown;
            capturePreferencesByAccount?: unknown;
          } | undefined;
          return {
            ...currentState,
            preferencesByAccount: normalizePreferencesByAccount(
              candidate?.preferencesByAccount,
            ),
            capturePreferencesByAccount: normalizePreferencesByAccount(
              candidate?.capturePreferencesByAccount,
            ),
          };
        },
        onRehydrateStorage: () => (state) => state?.setHasHydrated(true),
      },
    ),
  );
}

export const useRemoteParticipantAudioPreferenceStore =
  createRemoteParticipantAudioPreferenceStore();
