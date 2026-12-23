import { getElectronApi } from "@/core/platform/electron-api";
import { useNavigationStore } from "@/features/navigation/navigation-store";
import { clearGifCategoryCache } from "@/features/timeline/components/composer/gif-picker-search";
import { clearRemoteAnimatedImageCache } from "@/features/timeline/model/remote-animated-image-cache";
import { clearTextMessageLinkPreviewCache } from "@/features/timeline/renderers/text/link-preview-cache";
import { useTrustedRemoteGifOriginsStore } from "@/features/timeline/trusted-remote-gif-origins-access";
import { forgetRecoveryProgress, recoverySavedStoragePrefix, securitySetupStoragePrefix } from "@/features/verification/setup/setup-progress";
import {
  soundboardAudioEngine,
  useSoundboardAudioPreferenceStore,
  useSoundboardStore,
} from "@/features/soundboard/retirement-access";
import { useRemoteParticipantAudioPreferenceStore } from "@/features/voice/audio-preference-access";
import { useTrustedVoiceFocusStore } from "@/features/voice/trusted-focus-access";
import { avatarCache } from "@/shared/avatar-cache";
import { clearImageLoadCacheForClient, resetImageLoadCache } from "@/shared/image-load-cache";
import { ACTIVE_CLIENT_STORAGE_KEY } from "./client-session-model";
import { useNavigationMemoryStore } from "./navigation-memory-store";
import { useRoomOrderStore } from "./room-order-store";

const positionPrefix = "tungstn-position:";

type AccountStateCleanupHandler = (retiredClientIds: readonly string[], clearAll: boolean) => void;
const accountStateCleanupHandlers = new Set<AccountStateCleanupHandler>();

export function registerAccountStateCleanup(handler: AccountStateCleanupHandler): () => void {
  accountStateCleanupHandlers.add(handler);
  return () => {
    accountStateCleanupHandlers.delete(handler);
  };
}

function storageKeys(): string[] {
  return Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index))
    .filter((key): key is string => key !== null);
}

function positionOwner(key: string): string | null {
  try {
    const tuple: unknown = JSON.parse(key.slice(positionPrefix.length));
    return Array.isArray(tuple) && typeof tuple[0] === "string" ? tuple[0] : null;
  } catch { return null; }
}

function scopeOwner(key: string): string | null {
  // Native client IDs percent-encode colons. Older unscoped space IDs start with '!'.
  const colon = key.indexOf(":");
  return colon > 0 && !key.startsWith("!") ? key.slice(0, colon) : null;
}

function clearRoomEmojiHistory(): void {
  const frequentKey = "emoji-mart.frequently";
  const lastKey = "emoji-mart.last";
  const raw = localStorage.getItem(frequentKey);
  if (raw) {
    try {
      const entries: unknown = JSON.parse(raw);
      if (!entries || typeof entries !== "object" || Array.isArray(entries)) throw new Error("Invalid emoji history");
      const native = Object.entries(entries).filter(([id]) => !id.startsWith("room-"));
      if (native.length) localStorage.setItem(frequentKey, JSON.stringify(Object.fromEntries(native)));
      else localStorage.removeItem(frequentKey);
    } catch { localStorage.removeItem(frequentKey); }
  }
  const last = localStorage.getItem(lastKey);
  if (last) {
    try {
      const id: unknown = JSON.parse(last);
      if (typeof id !== "string" || id.startsWith("room-")) localStorage.removeItem(lastKey);
    } catch { localStorage.removeItem(lastKey); }
  }
}

export function clearAccountRendererState(clientIds: readonly string[], clearAll = false): void {
  if (typeof window === "undefined") return;
  const retired = new Set(clientIds);
  const keep = (owner: string | null) => !clearAll && owner !== null && !retired.has(owner);
  const keptEntries = <T>(record: Record<string, T>, scoped = false): Record<string, T> =>
    Object.fromEntries(Object.entries(record).filter(([key]) => keep(scoped ? scopeOwner(key) : key)));

  const navigation = useNavigationStore.getState();
  if (clearAll) {
    for (const id of Object.keys(navigation.views)) retired.add(id);
    for (const entry of navigation.entries) retired.add(entry.clientId);
  }
  navigation.forgetAccounts([...retired], true);
  useNavigationMemoryStore.setState(state => ({ lastRoomByScope: keptEntries(state.lastRoomByScope, true) }));
  useRoomOrderStore.setState(state => ({
    orderBySpace: keptEntries(state.orderBySpace, true),
  }));
  useRemoteParticipantAudioPreferenceStore.setState(state => ({
    preferencesByAccount: keptEntries(state.preferencesByAccount),
    capturePreferencesByAccount: keptEntries(state.capturePreferencesByAccount),
  }));
  useSoundboardAudioPreferenceStore.setState(state => ({
    mutedSendersByAccount: keptEntries(state.mutedSendersByAccount),
  }));
  const retiredList = [...retired];
  for (const handler of accountStateCleanupHandlers) {
    handler(retiredList, clearAll);
  }
  if (clearAll) {
    soundboardAudioEngine.stopAll();
    useSoundboardStore.getState().reset();
    soundboardAudioEngine.clearCache();
  } else {
    for (const id of retired) {
      useSoundboardStore.getState().clearClient(id);
    }
  }
  useTrustedVoiceFocusStore.setState(state => ({
    originsByAccount: keptEntries(state.originsByAccount),
  }));
  useTrustedRemoteGifOriginsStore.setState(state => ({
    originsByAccount: keptEntries(state.originsByAccount),
  }));
  for (const id of retired) forgetRecoveryProgress(id);
  clearTextMessageLinkPreviewCache();
  if (clearAll) {
    clearGifCategoryCache();
    clearRemoteAnimatedImageCache();
    avatarCache.reset();
    resetImageLoadCache();
  } else {
    for (const id of retired) {
      clearGifCategoryCache(id);
      clearRemoteAnimatedImageCache(id);
      avatarCache.clearForClient(id);
      clearImageLoadCacheForClient(id);
    }
  }
  try {
    if (clearAll) {
      localStorage.clear();
    } else {
      for (const key of storageKeys()) {
        if (key.startsWith(positionPrefix) && !keep(positionOwner(key))) localStorage.removeItem(key);
      }
      if (!keep(localStorage.getItem(ACTIVE_CLIENT_STORAGE_KEY))) localStorage.removeItem(ACTIVE_CLIENT_STORAGE_KEY);
      clearRoomEmojiHistory();
    }
  } catch {
    // Still flush/clear Chromium storage via Electron main if localStorage throws.
  }
  getElectronApi()?.flushRendererStorage?.(clearAll);
}

/** Use a complete native restore report, including accounts awaiting reauthentication. */
export function reconcileAccountRendererState(retained: ReadonlySet<string>): void {
  if (typeof window === "undefined") return;
  const order = useRoomOrderStore.getState();
  const owners = new Set<string | null>([
    localStorage.getItem(ACTIVE_CLIENT_STORAGE_KEY),
    ...Object.keys(useNavigationStore.getState().views),
    ...Object.keys(useNavigationMemoryStore.getState().lastRoomByScope).map(scopeOwner),
    ...Object.keys(order.orderBySpace).map(scopeOwner),
    ...Object.keys(useRemoteParticipantAudioPreferenceStore.getState().preferencesByAccount),
    ...Object.keys(useRemoteParticipantAudioPreferenceStore.getState().capturePreferencesByAccount),
    ...Object.keys(useSoundboardAudioPreferenceStore.getState().mutedSendersByAccount),
    ...Object.keys(useSoundboardStore.getState().accountStateByClient),
    ...Object.keys(useSoundboardStore.getState().roomStateByKey).map((key) => {
      const sep = key.indexOf("::");
      return sep > 0 ? key.slice(0, sep) : null;
    }),
    ...Object.keys(useTrustedVoiceFocusStore.getState().originsByAccount),
    ...Object.keys(useTrustedRemoteGifOriginsStore.getState().originsByAccount),
  ]);
  for (const key of storageKeys()) {
    if (key.startsWith(positionPrefix)) owners.add(positionOwner(key));
    else if (key.startsWith(recoverySavedStoragePrefix)) owners.add(key.slice(recoverySavedStoragePrefix.length));
    else if (key.startsWith(securitySetupStoragePrefix)) owners.add(key.slice(securitySetupStoragePrefix.length));
  }
  const retired = [...owners].filter((owner): owner is string => owner !== null && !retained.has(owner));
  const unscopedOrders = Object.keys(order.orderBySpace).some(key => !scopeOwner(key));
  const orphanedEmoji = !retained.size && [localStorage.getItem("emoji-mart.frequently"), localStorage.getItem("emoji-mart.last")]
    .some(value => value?.includes('"room-'));
  const orphanedPositions = !retained.size && storageKeys().some(key => key.startsWith(positionPrefix));
  if (retired.length || unscopedOrders || orphanedEmoji || orphanedPositions) clearAccountRendererState(retired, retained.size === 0);
}
