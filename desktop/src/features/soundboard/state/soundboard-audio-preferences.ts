import { create, type StoreApi, type UseBoundStore } from "zustand";
import {
  createJSONStorage,
  persist,
  type StateStorage,
} from "zustand/middleware";
import { getSafeLocalStorage } from "@/stores/persist-storage";

export const DEFAULT_SOUNDBOARD_MASTER_VOLUME = 100;

export type MutedSoundboardSendersByAccount = Record<
  string,
  Record<string, true>
>;

export interface SoundboardAudioPreferenceState {
  masterVolume: number;
  isMuted: boolean;
  legacyCompatFallbackEnabled: boolean;
  mutedSendersByAccount: MutedSoundboardSendersByAccount;
  hasHydrated: boolean;
  setMasterVolume: (volumePercent: number) => void;
  setMuted: (muted: boolean) => void;
  toggleMuted: () => void;
  setLegacyCompatFallbackEnabled: (enabled: boolean) => void;
  setSenderMuted: (clientId: string, userId: string, muted: boolean) => void;
  toggleSenderMuted: (clientId: string, userId: string) => void;
  isSenderMuted: (clientId: string, userId: string) => boolean;
  clearAccount: (clientId: string) => void;
  setHasHydrated: (hasHydrated: boolean) => void;
}

export function clampSoundboardMasterVolume(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_SOUNDBOARD_MASTER_VOLUME;
  return Math.min(100, Math.max(0, Math.round(value)));
}

export function soundboardMasterVolumeToScalar(volumePercent: number): number {
  return clampSoundboardMasterVolume(volumePercent) / 100;
}

const FORBIDDEN_RECORD_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

function isSafeRecordKey(key: string): boolean {
  return key.length > 0 && !FORBIDDEN_RECORD_KEYS.has(key);
}

function normalizeMutedSendersByAccount(
  value: unknown,
): MutedSoundboardSendersByAccount {
  if (!value || typeof value !== "object") return {};
  const normalized: MutedSoundboardSendersByAccount = {};
  for (const [clientId, senders] of Object.entries(value)) {
    if (!isSafeRecordKey(clientId) || !senders || typeof senders !== "object") {
      continue;
    }
    const mutedUsers: Record<string, true> = {};
    for (const [userId, muted] of Object.entries(senders)) {
      if (isSafeRecordKey(userId) && muted === true) {
        mutedUsers[userId] = true;
      }
    }
    if (Object.keys(mutedUsers).length > 0) {
      normalized[clientId] = mutedUsers;
    }
  }
  return normalized;
}

function updateMutedSendersMap(
  currentMap: MutedSoundboardSendersByAccount,
  clientId: string,
  userId: string,
  muted: boolean,
): MutedSoundboardSendersByAccount {
  if (!isSafeRecordKey(clientId) || !isSafeRecordKey(userId)) return currentMap;
  const nextForAccount = { ...(currentMap[clientId] ?? {}) };
  if (muted) {
    nextForAccount[userId] = true;
  } else {
    delete nextForAccount[userId];
  }

  const nextMap = { ...currentMap };
  if (Object.keys(nextForAccount).length === 0) {
    delete nextMap[clientId];
  } else {
    nextMap[clientId] = nextForAccount;
  }
  return nextMap;
}

export type SoundboardAudioPreferenceStore = UseBoundStore<
  StoreApi<SoundboardAudioPreferenceState>
>;

export function createSoundboardAudioPreferenceStore(
  storage: StateStorage = getSafeLocalStorage(),
): SoundboardAudioPreferenceStore {
  return create<SoundboardAudioPreferenceState>()(
    persist(
      (set, get) => ({
        masterVolume: DEFAULT_SOUNDBOARD_MASTER_VOLUME,
        isMuted: false,
        legacyCompatFallbackEnabled: false,
        mutedSendersByAccount: {},
        hasHydrated: false,
        setMasterVolume: (volumePercent) =>
          set({
            masterVolume: clampSoundboardMasterVolume(volumePercent),
          }),
        setMuted: (muted) => set({ isMuted: muted }),
        toggleMuted: () => set((state) => ({ isMuted: !state.isMuted })),
        setLegacyCompatFallbackEnabled: (enabled) =>
          set({ legacyCompatFallbackEnabled: enabled }),
        setSenderMuted: (clientId, userId, muted) =>
          set((state) => ({
            mutedSendersByAccount: updateMutedSendersMap(
              state.mutedSendersByAccount,
              clientId,
              userId,
              muted,
            ),
          })),
        toggleSenderMuted: (clientId, userId) => {
          const currentlyMuted = get().isSenderMuted(clientId, userId);
          get().setSenderMuted(clientId, userId, !currentlyMuted);
        },
        isSenderMuted: (clientId, userId) =>
          get().mutedSendersByAccount[clientId]?.[userId] === true,
        clearAccount: (clientId) =>
          set((state) => {
            if (!Object.hasOwn(state.mutedSendersByAccount, clientId)) {
              return state;
            }
            const next = { ...state.mutedSendersByAccount };
            delete next[clientId];
            return { mutedSendersByAccount: next };
          }),
        setHasHydrated: (hasHydrated) => set({ hasHydrated }),
      }),
      {
        name: "soundboard-audio-preferences",
        version: 1,
        storage: createJSONStorage(() => storage),
        partialize: (state) => ({
          masterVolume: state.masterVolume,
          isMuted: state.isMuted,
          legacyCompatFallbackEnabled: state.legacyCompatFallbackEnabled,
          mutedSendersByAccount: state.mutedSendersByAccount,
        }),
        migrate: (persistedState) => {
          const candidate =
            persistedState && typeof persistedState === "object"
              ? (persistedState as {
                  masterVolume?: unknown;
                  isMuted?: unknown;
                  legacyCompatFallbackEnabled?: unknown;
                  mutedSendersByAccount?: unknown;
                })
              : {};
          return {
            masterVolume: clampSoundboardMasterVolume(
              typeof candidate.masterVolume === "number"
                ? candidate.masterVolume
                : DEFAULT_SOUNDBOARD_MASTER_VOLUME,
            ),
            isMuted: candidate.isMuted === true,
            legacyCompatFallbackEnabled:
              candidate.legacyCompatFallbackEnabled === true,
            mutedSendersByAccount: normalizeMutedSendersByAccount(
              candidate.mutedSendersByAccount,
            ),
            hasHydrated: false,
          };
        },
        merge: (persistedState, currentState) => {
          const candidate = persistedState as
            | {
                masterVolume?: unknown;
                isMuted?: unknown;
                legacyCompatFallbackEnabled?: unknown;
                mutedSendersByAccount?: unknown;
              }
            | undefined;
          return {
            ...currentState,
            masterVolume: clampSoundboardMasterVolume(
              typeof candidate?.masterVolume === "number"
                ? candidate.masterVolume
                : currentState.masterVolume,
            ),
            isMuted:
              typeof candidate?.isMuted === "boolean"
                ? candidate.isMuted
                : currentState.isMuted,
            legacyCompatFallbackEnabled:
              typeof candidate?.legacyCompatFallbackEnabled === "boolean"
                ? candidate.legacyCompatFallbackEnabled
                : currentState.legacyCompatFallbackEnabled,
            mutedSendersByAccount: normalizeMutedSendersByAccount(
              candidate?.mutedSendersByAccount,
            ),
          };
        },
        onRehydrateStorage: () => (state) => state?.setHasHydrated(true),
      },
    ),
  );
}

export const useSoundboardAudioPreferenceStore =
  createSoundboardAudioPreferenceStore();
