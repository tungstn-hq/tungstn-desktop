import { getPreference } from "@/core/bridge/preferences";
import { preferenceKeys, preferenceStorageKey } from "@/core/preferences/preference-keys";
import type { TimelineReceiptType } from "@/core/types";

/**
 * Resolves the effective Matrix receipt type for an account's explicit manual
 * "Mark as Read" action. Fails closed to `"m.read.private"` if preference
 * loading fails so public `m.read` receipts are never leaked unintentionally.
 */
export async function resolveAccountReadReceiptType(
  clientId: string,
): Promise<TimelineReceiptType> {
  if (!clientId) return "m.read.private";
  try {
    const key = preferenceKeys.accountPrivacyReadReceipts(clientId);
    const storageKey = preferenceStorageKey(key, clientId);
    let value = await getPreference(storageKey);
    if (value === null && storageKey !== key) {
      value = await getPreference(key);
    }
    return value === null || value === true ? "m.read" : "m.read.private";
  } catch {
    return "m.read.private";
  }
}
