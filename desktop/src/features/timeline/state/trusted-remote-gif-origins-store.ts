import { create, type StoreApi, type UseBoundStore } from "zustand";
import {
  createJSONStorage,
  persist,
  type StateStorage,
} from "zustand/middleware";
import { getSafeLocalStorage } from "@/stores/persist-storage";
import { isIpLiteralHost, isPublicImageHost } from "../renderers/text/remote-animated-image";

export const TRUSTED_REMOTE_GIF_ORIGINS_STORAGE_KEY = "timeline-trusted-remote-gif-origins";
export const MAX_TRUSTED_ORIGINS_PER_ACCOUNT = 64;

const CONTROL_CHAR_OR_BACKSLASH_PATTERN = /[\u0000-\u001F\u007F-\u009F\\]/;
const FORBIDDEN_ACCOUNT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const WILDCARD_ORIGIN_PREFIX = "https://*.";
const COMMON_CCTLD_SECOND_LABELS = new Set([
  "ac",
  "co",
  "com",
  "ed",
  "edu",
  "firm",
  "gc",
  "gen",
  "go",
  "gov",
  "govt",
  "gr",
  "id",
  "ind",
  "ltd",
  "me",
  "ne",
  "net",
  "or",
  "org",
  "plc",
  "sch",
]);
const BLOCKED_TWO_LABEL_WILDCARD_BASES = new Set([
  "eu.org",
  "uk.com",
  "us.com",
  "de.com",
]);
const BLOCKED_MULTI_TENANT_WILDCARD_SUFFIXES: readonly string[] = [
  "akamaized.net",
  "akamaihd.net",
  "amazonaws.com",
  "appspot.com",
  "azureedge.net",
  "azurewebsites.net",
  "b-cdn.net",
  "backblazeb2.com",
  "bitbucket.io",
  "blob.core.windows.net",
  "blogspot.com",
  "carrd.co",
  "cloudfront.net",
  "ddns.net",
  "deno.dev",
  "digitaloceanspaces.com",
  "duckdns.org",
  "fastly.net",
  "fastlylb.net",
  "firebaseapp.com",
  "firebasestorage.googleapis.com",
  "fly.dev",
  "github.io",
  "githubusercontent.com",
  "gitlab.io",
  "glitch.me",
  "googleapis.com",
  "googleusercontent.com",
  "herokuapp.com",
  "hf.space",
  "jsdelivr.net",
  "neocities.org",
  "netlify.app",
  "ngrok-free.app",
  "ngrok.io",
  "no-ip.org",
  "notion.site",
  "onrender.com",
  "pages.dev",
  "pythonanywhere.com",
  "r2.cloudflarestorage.com",
  "r2.dev",
  "railway.app",
  "replit.app",
  "replit.dev",
  "storage.googleapis.com",
  "surge.sh",
  "trycloudflare.com",
  "tumblr.com",
  "unpkg.com",
  "vercel.app",
  "web.app",
  "wordpress.com",
  "workers.dev",
];

function matchesBlockedMultiTenantSuffix(hostname: string): boolean {
  return BLOCKED_MULTI_TENANT_WILDCARD_SUFFIXES.some(
    (suffix) => hostname === suffix || hostname.endsWith(`.${suffix}`),
  );
}

function isAllowedWildcardBaseDomain(hostname: string): boolean {
  const labels = hostname.split(".");
  if (labels.length < 2) return false;
  if (matchesBlockedMultiTenantSuffix(hostname)) return false;
  if (labels.length === 2) {
    if (BLOCKED_TWO_LABEL_WILDCARD_BASES.has(hostname)) return false;
    const second = labels[0] ?? "";
    const top = labels[1] ?? "";
    if (top.length === 2 && COMMON_CCTLD_SECOND_LABELS.has(second)) {
      return false;
    }
  }
  return true;
}

function isSafeAccountKey(clientId: string): boolean {
  return Boolean(clientId) && !FORBIDDEN_ACCOUNT_KEYS.has(clientId);
}

function getOwnAccountOrigins(
  originsByAccount: TrustedRemoteGifOriginsByAccount,
  clientId: string,
): string[] | undefined {
  if (!isSafeAccountKey(clientId)) return undefined;
  return Object.hasOwn(originsByAccount, clientId) ? originsByAccount[clientId] : undefined;
}

export type TrustedRemoteGifOriginsByAccount = Record<string, string[]>;

export interface TrustedRemoteGifOriginsState {
  originsByAccount: TrustedRemoteGifOriginsByAccount;
  hasHydrated: boolean;
  trustOrigin: (clientId: string, origin: string) => void;
  revokeOrigin: (clientId: string, origin: string) => void;
  clearOriginsForAccount: (clientId: string) => void;
  isOriginTrusted: (clientId: string, origin: string) => boolean;
  setHasHydrated: (hasHydrated: boolean) => void;
}

export function normalizeExactTrustedRemoteGifOrigin(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  if (CONTROL_CHAR_OR_BACKSLASH_PATTERN.test(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed) || trimmed.includes("*")) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
    if (parsed.port !== "") return null;
    if (parsed.origin !== trimmed) return null;
    if (
      !parsed.hostname
      || parsed.hostname.startsWith(".")
      || parsed.hostname.endsWith(".")
      || parsed.hostname.includes("..")
    ) {
      return null;
    }
    if (isIpLiteralHost(parsed.hostname) || !isPublicImageHost(parsed.hostname)) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function normalizeTrustedRemoteGifOrigin(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  if (CONTROL_CHAR_OR_BACKSLASH_PATTERN.test(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  if (trimmed.startsWith(WILDCARD_ORIGIN_PREFIX)) {
    const baseHost = trimmed.slice(WILDCARD_ORIGIN_PREFIX.length);
    if (!baseHost || baseHost.includes("*")) return null;
    const normalizedBase = normalizeExactTrustedRemoteGifOrigin(`https://${baseHost}`);
    if (!normalizedBase) return null;
    const hostname = normalizedBase.slice("https://".length);
    if (!isAllowedWildcardBaseDomain(hostname)) return null;
    return `${WILDCARD_ORIGIN_PREFIX}${hostname}`;
  }
  return normalizeExactTrustedRemoteGifOrigin(trimmed);
}

/**
 * Normalizes user-entered Settings input such as `*.tenor.com`, `https://*.tenor.com`,
 * `media1.tenor.com`, or `https://media1.tenor.com` into a canonical trusted entry.
 */
export function parseTrustedRemoteGifOriginInput(raw: string): string | null {
  if (typeof raw !== "string" || CONTROL_CHAR_OR_BACKSLASH_PATTERN.test(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  const withScheme = trimmed.includes("://") ? trimmed : `https://${trimmed}`;
  if (!withScheme.toLowerCase().startsWith("https://")) return null;
  const withoutTrailingSlash = withScheme.endsWith("/") && withScheme.indexOf("/", 8) === withScheme.length - 1
    ? withScheme.slice(0, -1)
    : withScheme;
  const rest = withoutTrailingSlash.slice("https://".length);
  if (!rest || /[/?#@:]/.test(rest)) return null;
  return normalizeTrustedRemoteGifOrigin(`https://${rest.toLowerCase()}`);
}

export function isTrustedRemoteGifOriginMatch(
  trustedEntries: readonly string[],
  rawOrigin: string,
): boolean {
  const candidate = normalizeExactTrustedRemoteGifOrigin(rawOrigin);
  if (!candidate) return false;
  const candidateHost = candidate.slice("https://".length);
  for (const entry of trustedEntries) {
    if (entry === candidate) return true;
    if (entry.startsWith(WILDCARD_ORIGIN_PREFIX)) {
      const baseHost = entry.slice(WILDCARD_ORIGIN_PREFIX.length);
      const suffix = `.${baseHost}`;
      if (
        baseHost.length > 0
        && isAllowedWildcardBaseDomain(baseHost)
        && candidateHost.length > suffix.length
        && candidateHost.endsWith(suffix)
      ) {
        const leftLabel = candidateHost.slice(0, candidateHost.length - suffix.length);
        if (leftLabel.length > 0 && !leftLabel.includes(".")) {
          return true;
        }
      }
    }
  }
  return false;
}

function normalizeOriginsList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    const origin = normalizeTrustedRemoteGifOrigin(entry);
    if (!origin || seen.has(origin)) continue;
    seen.add(origin);
    unique.push(origin);
    if (unique.length >= MAX_TRUSTED_ORIGINS_PER_ACCOUNT) break;
  }
  return unique;
}

function normalizeOriginsByAccount(value: unknown): TrustedRemoteGifOriginsByAccount {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const normalized: TrustedRemoteGifOriginsByAccount = {};
  for (const [clientId, rawOrigins] of Object.entries(value)) {
    if (!isSafeAccountKey(clientId)) continue;
    const origins = normalizeOriginsList(rawOrigins);
    if (origins.length > 0) normalized[clientId] = origins;
  }
  return normalized;
}

function createSafeStateStorage(storage: StateStorage): StateStorage {
  return {
    getItem: (name) => {
      try {
        const raw = storage.getItem(name);
        if (typeof raw === "string") {
          JSON.parse(raw);
        }
        return raw;
      } catch {
        return null;
      }
    },
    setItem: (name, value) => {
      try {
        storage.setItem(name, value);
      } catch {
        // Ignore storage write failures (e.g. quota or denied access).
      }
    },
    removeItem: (name) => {
      try {
        storage.removeItem(name);
      } catch {
        // Ignore storage removal failures.
      }
    },
  };
}

export type TrustedRemoteGifOriginsStore = UseBoundStore<StoreApi<TrustedRemoteGifOriginsState>>;

export function createTrustedRemoteGifOriginsStore(
  storage: StateStorage = getSafeLocalStorage(),
): TrustedRemoteGifOriginsStore {
  const safeStorage = createSafeStateStorage(storage);
  return create<TrustedRemoteGifOriginsState>()(
    persist(
      (set, get) => ({
        originsByAccount: {},
        hasHydrated: false,
        trustOrigin: (clientId, rawOrigin) => {
          const origin = normalizeTrustedRemoteGifOrigin(rawOrigin);
          if (!isSafeAccountKey(clientId) || !origin) return;
          set((state) => {
            const current = getOwnAccountOrigins(state.originsByAccount, clientId) ?? [];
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
          const origin = normalizeTrustedRemoteGifOrigin(rawOrigin);
          if (!isSafeAccountKey(clientId) || !origin) return;
          set((state) => {
            const current = getOwnAccountOrigins(state.originsByAccount, clientId);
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
        clearOriginsForAccount: (clientId) => {
          if (!isSafeAccountKey(clientId)) return;
          set((state) => {
            if (!Object.hasOwn(state.originsByAccount, clientId)) return state;
            const originsByAccount = { ...state.originsByAccount };
            delete originsByAccount[clientId];
            return { originsByAccount };
          });
        },
        isOriginTrusted: (clientId, rawOrigin) => {
          if (!isSafeAccountKey(clientId)) return false;
          const entries = getOwnAccountOrigins(get().originsByAccount, clientId);
          if (!entries || entries.length === 0) return false;
          const normalized = normalizeTrustedRemoteGifOrigin(rawOrigin);
          if (!normalized) return false;
          if (normalized.startsWith(WILDCARD_ORIGIN_PREFIX)) {
            return entries.includes(normalized);
          }
          return isTrustedRemoteGifOriginMatch(entries, normalized);
        },
        setHasHydrated: (hasHydrated) => set({ hasHydrated }),
      }),
      {
        name: TRUSTED_REMOTE_GIF_ORIGINS_STORAGE_KEY,
        version: 1,
        storage: createJSONStorage(() => safeStorage),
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

export const useTrustedRemoteGifOriginsStore = createTrustedRemoteGifOriginsStore();
