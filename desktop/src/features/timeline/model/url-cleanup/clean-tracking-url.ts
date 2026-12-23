import { Engine, HTTPMethod, NetworkRuleOption, RemoveParamModifier, Request, RequestType } from "@adguard/tsurlfilter";
import rules from "../../../../../vendor/url-tracking/supported-rules.txt?raw";
import { urlCleanupPolicyKey, type UrlCleanupPolicy } from "./policy";

const MAX_URL_LENGTH = 16_384;
const CACHE_SIZE = 1_000;

export interface CleanUrlResult {
    url: string;
    changed: boolean;
}

function isProtectedUrl(url: URL): boolean {
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    if (host === "matrix.to" || host.endsWith(".matrix.to")) return true;
    const keys = new Set([...url.searchParams.keys()].map((key) => key.toLowerCase()));
    if (keys.has("x-amz-signature") || keys.has("x-goog-signature")) return true;
    if (keys.has("signature") && (keys.has("awsaccesskeyid") || keys.has("googleaccessid"))) return true;
    // Azure service/account/user-delegation SAS. Be conservative even if the
    // caller omitted one of the usual expiry, resource, or permission fields.
    return keys.has("sig") && keys.has("sv");
}

/** Validate removals against the original query bytes, including duplicates. */
export function isParameterOnlyRemoval(original: string, cleaned: string): boolean {
    const queryStart = original.indexOf("?");
    if (queryStart < 0) return cleaned === original;
    const base = original.slice(0, queryStart);
    if (cleaned === base) return true;
    if (!cleaned.startsWith(`${base}?`)) return false;
    const retained = cleaned.slice(queryStart + 1).split("&");
    const source = original.slice(queryStart + 1).split("&");
    let index = 0;
    for (const part of retained) {
        while (index < source.length && source[index] !== part) index += 1;
        if (index === source.length) return false;
        index += 1;
    }
    return retained.length < source.length;
}

function removeMatchingParameters(engine: Engine, raw: string): string {
    if (!raw.includes("?")) return raw;
    // Request requires a canonical scheme; removals still use original bytes.
    const navigation = new URL(raw).href;
    const matching = engine.matchRequest(new Request(navigation, navigation, RequestType.Document, HTTPMethod.GET));
    const documentRule = matching.getBasicResult();
    if (documentRule?.isAllowlist() && (
        documentRule.isFilteringDisabled()
        || documentRule.isOptionEnabled(NetworkRuleOption.Urlblock)
        || documentRule.isOptionEnabled(NetworkRuleOption.Genericblock)
    )) return raw;

    let cleaned = raw;
    for (const rule of matching.getRemoveParamRules()) {
        if (rule.isAllowlist()) continue;
        const modifier = rule.getAdvancedModifier();
        if (!(modifier instanceof RemoveParamModifier)) continue;
        // Defense in depth: the importer excludes destructive actions.
        if (!modifier.getValue() || modifier.getValue().startsWith("~")) continue;
        cleaned = modifier.removeParameters(cleaned);
    }
    return cleaned;
}

/** The factory also lets qualification fixtures exercise upstream semantics. */
export function createTrackingUrlCleaner(content: string): (rawUrl: string, policy: UrlCleanupPolicy) => CleanUrlResult {
    let engine: Engine | undefined;
    const cache = new Map<string, CleanUrlResult>();

    return (rawUrl, policy) => {
        const original = { url: rawUrl, changed: false };
        if (!policy.enabled || rawUrl.length > MAX_URL_LENGTH || !/^https?:\/\//i.test(rawUrl)) return original;
        const fragmentStart = rawUrl.indexOf("#");
        const navigationUrl = fragmentStart < 0 ? rawUrl : rawUrl.slice(0, fragmentStart);
        const fragment = fragmentStart < 0 ? "" : rawUrl.slice(fragmentStart);
        const queryStart = navigationUrl.indexOf("?");
        if (queryStart < 0 || queryStart === navigationUrl.length - 1) return original;
        const key = `${urlCleanupPolicyKey(policy)}\u0000${rawUrl}`;
        const cached = cache.get(key);
        if (cached) return cached;

        let result = original;
        try {
            const parsed = new URL(rawUrl);
            // URL parsing can silently repair whitespace/backslashes. Such
            // input is outside this adapter's parameter-only contract.
            if (/[\s\\]/.test(rawUrl) || isProtectedUrl(parsed)) return original;
            decodeURI(rawUrl);
            // AdGuard normalizes empty query pieces after a removal. Preserve
            // the entire input when that could change retained bytes.
            if (navigationUrl.slice(queryStart + 1).split("&").some((part) => part === "")) return original;
            engine ??= Engine.createSync({ filters: [{ id: 17, content, ignoreCosmetic: true, ignoreJS: true }] });
            const cleaned = removeMatchingParameters(engine, navigationUrl);
            // Query-dependent exceptions can stop matching after another key
            // is removed. Preserve such URLs, so paste/send/render stay
            // idempotent without losing an exception on a later pass.
            if (cleaned !== navigationUrl && isParameterOnlyRemoval(navigationUrl, cleaned)
                && removeMatchingParameters(engine, cleaned) === cleaned) {
                result = { url: cleaned + fragment, changed: true };
            }
        } catch {
            // Untrusted message content and malformed percent encoding must
            // never break rendering/sending. Do not log URL or parameter data.
        }
        cache.set(key, result);
        if (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value!);
        return result;
    };
}

export const cleanTrackingUrl = createTrackingUrlCleaner(rules);
