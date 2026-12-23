import { setPreference } from "@/core/bridge/preferences";
import type { PreferenceValue } from "@/core/types";

export interface PreferenceCommittedEvent {
  key: string;
  storageKey: string;
  value: PreferenceValue;
}

interface CommitPreferenceOptions {
  key: string;
  storageKey?: string;
  value: PreferenceValue;
}

type PreferenceCommittedListener = (event: PreferenceCommittedEvent) => void;

const committedPreferenceListeners = new Set<PreferenceCommittedListener>();

function publishPreferenceCommitted(event: PreferenceCommittedEvent): void {
  for (const listener of [...committedPreferenceListeners]) {
    try {
      listener(event);
    } catch (error) {
      console.error("[preferences] committed-listener-failed", {
        error,
        key: event.key,
        storageKey: event.storageKey,
      });
    }
  }
}

export function subscribePreferenceCommits(
  listener: PreferenceCommittedListener,
): () => void {
  committedPreferenceListeners.add(listener);
  return () => committedPreferenceListeners.delete(listener);
}

export async function commitPreference({
  key,
  storageKey = key,
  value,
}: CommitPreferenceOptions): Promise<void> {
  await setPreference(storageKey, value);
  publishPreferenceCommitted({ key, storageKey, value });
}
