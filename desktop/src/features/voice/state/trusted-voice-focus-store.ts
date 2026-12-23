import { create, type StoreApi, type UseBoundStore } from "zustand";
import {
  createJSONStorage,
  persist,
  type StateStorage,
} from "zustand/middleware";
import { getSafeLocalStorage } from "@/stores/persist-storage";

const MAX_TRUSTED_ORIGINS_PER_ACCOUNT = 64;

export type TrustedVoiceFocusOriginsByAccount = Record<string, string[]>;

export interface TrustedVoiceFocusState {
  originsByAccount: TrustedVoiceFocusOriginsByAccount;
  hasHydrated: boolean;
  trustOrigin: (clientId: string, origin: string) => void;
  revokeOrigin: (clientId: string, origin: string) => void;
  isOriginTrusted: (clientId: string, origin: string) => boolean;
  setHasHydrated: (hasHydrated: boolean) => void;
}

export function normalizeTrustedFocusOrigin(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
    if (parsed.origin !== trimmed) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function normalizeOriginsList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    const origin = normalizeTrustedFocusOrigin(entry);
    if (!origin || seen.has(origin)) continue;
    seen.add(origin);
    unique.push(origin);
    if (unique.length >= MAX_TRUSTED_ORIGINS_PER_ACCOUNT) break;
  }
  return unique;
}

function normalizeOriginsByAccount(value: unknown): TrustedVoiceFocusOriginsByAccount {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const normalized: TrustedVoiceFocusOriginsByAccount = {};
  for (const [clientId, rawOrigins] of Object.entries(value)) {
    if (!clientId) continue;
    const origins = normalizeOriginsList(rawOrigins);
    if (origins.length > 0) normalized[clientId] = origins;
  }
  return normalized;
}

export type TrustedVoiceFocusStore = UseBoundStore<StoreApi<TrustedVoiceFocusState>>;

export function createTrustedVoiceFocusStore(
  storage: StateStorage = getSafeLocalStorage(),
): TrustedVoiceFocusStore {
  return create<TrustedVoiceFocusState>()(
    persist(
      (set, get) => ({
        originsByAccount: {},
        hasHydrated: false,
        trustOrigin: (clientId, rawOrigin) => {
          const origin = normalizeTrustedFocusOrigin(rawOrigin);
          if (!clientId || !origin) return;
          set((state) => {
            const current = state.originsByAccount[clientId] ?? [];
            if (current.includes(origin)) return state;
            const nextList = [...current, origin].slice(-MAX_TRUSTED_ORIGINS_PER_ACCOUNT);
            return {
              originsByAccount: {
                ...state.originsByAccount,
                [clientId]: nextList,
              },
            };
          });
        },
        revokeOrigin: (clientId, rawOrigin) => {
          const origin = normalizeTrustedFocusOrigin(rawOrigin);
          if (!clientId || !origin) return;
          set((state) => {
            const current = state.originsByAccount[clientId];
            if (!current || !current.includes(origin)) return state;
            const nextList = current.filter((entry) => entry !== origin);
            const originsByAccount = { ...state.originsByAccount };
            if (nextList.length === 0) {
              delete originsByAccount[clientId];
            } else {
              originsByAccount[clientId] = nextList;
            }
            return { originsByAccount };
          });
        },
        isOriginTrusted: (clientId, rawOrigin) => {
          const origin = normalizeTrustedFocusOrigin(rawOrigin);
          if (!clientId || !origin) return false;
          return (get().originsByAccount[clientId] ?? []).includes(origin);
        },
        setHasHydrated: (hasHydrated) => set({ hasHydrated }),
      }),
      {
        name: "voice-trusted-external-focus-origins",
        version: 1,
        storage: createJSONStorage(() => storage),
        partialize: (state) => ({
          originsByAccount: state.originsByAccount,
        }),
        migrate: (persistedState) => {
          const candidate = persistedState && typeof persistedState === "object"
            ? persistedState as { originsByAccount?: unknown }
            : {};
          return {
            originsByAccount: normalizeOriginsByAccount(candidate.originsByAccount),
            hasHydrated: false,
          };
        },
        merge: (persistedState, currentState) => ({
          ...currentState,
          originsByAccount: normalizeOriginsByAccount(
            (persistedState as { originsByAccount?: unknown } | undefined)?.originsByAccount,
          ),
        }),
        onRehydrateStorage: () => (state) => state?.setHasHydrated(true),
      },
    ),
  );
}

export const useTrustedVoiceFocusStore = createTrustedVoiceFocusStore();
