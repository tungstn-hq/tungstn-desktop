import type { UrlPreview } from "@/core/types";
import { canonicalizeOEmbedCacheKey } from "../url-preview-utils";

const OEMBED_CACHE_MAX_ENTRIES = 64;
const OEMBED_POSITIVE_TTL_MS = 10 * 60 * 1000;
const OEMBED_NEGATIVE_TTL_MS = 30 * 1000;
export const EMBED_IDLE_CLEANUP_DELAY_MS = 20_000;

interface OEmbedCacheEntry {
    value: UrlPreview | null;
    expiresAt: number;
}

const oEmbedCache = new Map<string, OEmbedCacheEntry>();
const oEmbedInFlight = new Map<string, Promise<UrlPreview | null>>();
let oEmbedCacheGeneration = 0;

let activeEmbedIframeCount = 0;
let embedIdleCleanupTimer: ReturnType<typeof setTimeout> | null = null;

function buildOEmbedCacheKey(clientId: string, url: string): string {
    const canonical = canonicalizeOEmbedCacheKey(url) ?? url;
    return `${clientId}\u001f${canonical}`;
}

export function cancelPendingEmbedIdleCleanup(): void {
    if (embedIdleCleanupTimer !== null) {
        clearTimeout(embedIdleCleanupTimer);
        embedIdleCleanupTimer = null;
    }
}

export function registerMountedEmbedIframe(onIdleCleanup: () => void): () => void {
    const mountedGeneration = oEmbedCacheGeneration;
    activeEmbedIframeCount += 1;
    cancelPendingEmbedIdleCleanup();
    let released = false;

    return () => {
        if (released) return;
        released = true;
        activeEmbedIframeCount = Math.max(0, activeEmbedIframeCount - 1);
        if (activeEmbedIframeCount === 0) {
            cancelPendingEmbedIdleCleanup();
            // If an account switch, workspace reset, or logout occurred while this
            // embed was mounted, purge immediately after unmount rather than waiting
            // for the idle timer so teardown writes from the old OOPIF cannot survive.
            if (mountedGeneration !== oEmbedCacheGeneration) {
                onIdleCleanup();
                return;
            }
            embedIdleCleanupTimer = setTimeout(() => {
                embedIdleCleanupTimer = null;
                if (activeEmbedIframeCount === 0) {
                    onIdleCleanup();
                }
            }, EMBED_IDLE_CLEANUP_DELAY_MS);
        }
    };
}

export function clearTextMessageLinkPreviewCache(): void {
    oEmbedCacheGeneration += 1;
    oEmbedCache.clear();
    oEmbedInFlight.clear();
    cancelPendingEmbedIdleCleanup();
}

export function getCachedOEmbedPreview(clientId: string, url: string): UrlPreview | null | undefined {
    const key = buildOEmbedCacheKey(clientId, url);
    const entry = oEmbedCache.get(key);
    if (!entry) return undefined;
    if (Date.now() >= entry.expiresAt) {
        oEmbedCache.delete(key);
        return undefined;
    }
    oEmbedCache.delete(key);
    oEmbedCache.set(key, entry);
    return entry.value;
}

export function setCachedOEmbedPreview(clientId: string, url: string, value: UrlPreview | null): void {
    const key = buildOEmbedCacheKey(clientId, url);
    oEmbedCache.delete(key);
    while (oEmbedCache.size >= OEMBED_CACHE_MAX_ENTRIES) {
        const oldest = oEmbedCache.keys().next();
        if (oldest.done) break;
        oEmbedCache.delete(oldest.value);
    }
    const ttlMs = value ? OEMBED_POSITIVE_TTL_MS : OEMBED_NEGATIVE_TTL_MS;
    oEmbedCache.set(key, { value, expiresAt: Date.now() + ttlMs });
}

export function getOrFetchOEmbedPreview(
    clientId: string,
    url: string,
    fetcher: (targetUrl: string) => Promise<UrlPreview | null>,
): Promise<UrlPreview | null> {
    const cached = getCachedOEmbedPreview(clientId, url);
    if (cached !== undefined) return Promise.resolve(cached);

    const key = buildOEmbedCacheKey(clientId, url);
    const inFlight = oEmbedInFlight.get(key);
    if (inFlight) return inFlight;

    const requestGeneration = oEmbedCacheGeneration;
    const request = (async () => {
        const preview = await fetcher(url);
        if (requestGeneration === oEmbedCacheGeneration) {
            setCachedOEmbedPreview(clientId, url, preview);
        }
        return preview;
    })().finally(() => {
        if (oEmbedInFlight.get(key) === request) {
            oEmbedInFlight.delete(key);
        }
    });

    oEmbedInFlight.set(key, request);
    return request;
}
