import metadata from "../../../../../vendor/url-tracking/metadata.json";

export interface UrlCleanupPolicy {
    enabled: boolean;
    rulesRevision: string;
}

export const URL_CLEANUP_RULES_REVISION = `${metadata.sha256}:${metadata.adapterVersion}`;
export const DEFAULT_URL_CLEANUP_POLICY: UrlCleanupPolicy = Object.freeze({
    enabled: true,
    rulesRevision: URL_CLEANUP_RULES_REVISION,
});
export const DISABLED_URL_CLEANUP_POLICY: UrlCleanupPolicy = Object.freeze({
    enabled: false,
    rulesRevision: URL_CLEANUP_RULES_REVISION,
});

export function urlCleanupPolicyKey(policy: UrlCleanupPolicy): string {
    return `${policy.enabled ? "on" : "off"}:${policy.rulesRevision}`;
}
