import { useCallback, useEffect, useSyncExternalStore } from "react";
import { getPreference } from "@/core/bridge/preferences";
import { preferenceKeys } from "@/core/preferences/preference-keys";
import { subscribePreferenceCommits } from "@/core/preferences/preference-commits";
import { DEFAULT_URL_CLEANUP_POLICY, DISABLED_URL_CLEANUP_POLICY, type UrlCleanupPolicy } from "./policy";

interface PolicyState {
    policy: UrlCleanupPolicy;
    isLoading: boolean;
}
interface AccountPolicy {
    state: PolicyState;
    pending?: Promise<UrlCleanupPolicy>;
    generation: number;
    listeners: Set<() => void>;
}

const accounts = new Map<string, AccountPolicy>();
const pendingState: PolicyState = { policy: DISABLED_URL_CLEANUP_POLICY, isLoading: true };

function accountPolicy(clientId: string): AccountPolicy {
    const key = preferenceKeys.accountPrivacyUrlTrackingCleanup(clientId);
    let account = accounts.get(key);
    if (!account) {
        account = { state: pendingState, generation: 0, listeners: new Set() };
        accounts.set(key, account);
    }
    return account;
}

function resolve(account: AccountPolicy, enabled: boolean): UrlCleanupPolicy {
    const policy = enabled ? DEFAULT_URL_CLEANUP_POLICY : DISABLED_URL_CLEANUP_POLICY;
    account.state = { policy, isLoading: false };
    for (const listener of account.listeners) listener();
    return policy;
}

subscribePreferenceCommits((event) => {
    const account = accounts.get(event.storageKey);
    if (!account) return;
    account.generation += 1;
    resolve(account, typeof event.value === "boolean" ? event.value : true);
});

/** One preference read per account; send/save can await the same resolved value. */
export function resolveUrlCleanupPolicy(clientId: string): Promise<UrlCleanupPolicy> {
    const account = accountPolicy(clientId);
    if (!account.state.isLoading) return Promise.resolve(account.state.policy);
    if (account.pending) return account.pending;
    const generation = account.generation;
    account.pending = getPreference(preferenceKeys.accountPrivacyUrlTrackingCleanup(clientId))
        .catch(() => null)
        .then((value) => {
            if (generation !== account.generation) return account.state.policy;
            return resolve(account, typeof value === "boolean" ? value : true);
        });
    return account.pending;
}

export function useUrlCleanupPolicy(clientId: string): PolicyState {
    const account = accountPolicy(clientId);
    const subscribe = useCallback((listener: () => void) => {
        account.listeners.add(listener);
        return () => { account.listeners.delete(listener); };
    }, [account]);
    const snapshot = useCallback(() => account.state, [account]);
    const state = useSyncExternalStore(subscribe, snapshot, snapshot);
    useEffect(() => { void resolveUrlCleanupPolicy(clientId); }, [clientId]);
    return state;
}
