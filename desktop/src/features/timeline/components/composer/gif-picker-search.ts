import type { GifSearchAuthMode } from "@/core/types";
import { registerActiveWorkspaceResetter } from "@/stores/active-workspace-reset-registry";
import type { GifSearchResult } from "./gif-picker";
import {
    fetchGifSearchJson,
    parseHttpsGifSearchBaseUrl,
    type GifSearchAuthOptions,
} from "./gif-picker-auth";
import {
    normalizeProxyableRemoteAnimatedImageUrl,
    remoteAnimatedImageMimeType,
} from "../../renderers/text/remote-animated-image";

const MAX_RESULTS_PER_PAGE = 24;
const MAX_CATEGORIES = 36;
const MAX_CATEGORY_SEARCH_TERM_LENGTH = 120;
const MAX_CATEGORY_CACHE_ENTRIES = 8;
const CATEGORIES_WARM_TTL_MS = 30 * 60 * 1000;
const CATEGORIES_WARMING_TTL_MS = 30 * 1000;
const CATEGORIES_UNSUPPORTED_TTL_MS = 60 * 1000;

export interface GifCategory {
    name: string;
    searchTerm: string;
    imageUrl: string | null;
}

interface CachedCategoriesEntry {
    categories: GifCategory[];
    expiresAt: number;
}

const categoryCache = new Map<string, CachedCategoriesEntry>();
const inFlightCategoryRequests = new Map<string, Promise<GifCategory[]>>();
const categoryClientGenerations = new Map<string, number>();
let categoryCacheGeneration = 0;

function getCategoryClientGeneration(clientId: string | null | undefined): number {
    return categoryClientGenerations.get(clientId ?? "") ?? 0;
}

function isCategoryGenerationCurrent(
    clientId: string | null | undefined,
    expectedGlobal: number,
    expectedClient: number,
): boolean {
    return (
        categoryCacheGeneration === expectedGlobal
        && getCategoryClientGeneration(clientId) === expectedClient
    );
}

export function clearGifCategoryCache(clientId?: string): void {
    if (!clientId) {
        categoryCacheGeneration += 1;
        categoryClientGenerations.clear();
        categoryCache.clear();
        inFlightCategoryRequests.clear();
        return;
    }
    categoryClientGenerations.set(clientId, getCategoryClientGeneration(clientId) + 1);
    const prefix = `${clientId}\u001f`;
    for (const key of Array.from(categoryCache.keys())) {
        if (key.startsWith(prefix)) categoryCache.delete(key);
    }
    for (const key of Array.from(inFlightCategoryRequests.keys())) {
        if (key.startsWith(prefix)) inFlightCategoryRequests.delete(key);
    }
}

registerActiveWorkspaceResetter("gif-picker-categories", () => {
    clearGifCategoryCache();
});

export function parseTenorCategory(entry: Record<string, unknown>): GifCategory | null {
    const rawTerm = typeof entry.searchterm === "string" ? entry.searchterm.trim() : "";
    if (!rawTerm || rawTerm.length > MAX_CATEGORY_SEARCH_TERM_LENGTH) return null;
    const rawName = typeof entry.name === "string" ? entry.name.trim().replace(/^#+/, "").trim() : "";
    const name = rawName || rawTerm;
    const rawImage = typeof entry.image === "string" ? entry.image.trim() : "";
    const imageUrl = rawImage ? normalizeProxyableRemoteAnimatedImageUrl(rawImage) : null;
    return {
        name,
        searchTerm: rawTerm,
        imageUrl,
    };
}

function writeCategoryCache(key: string, categories: GifCategory[], ttlMs: number): void {
    if (categoryCache.has(key)) categoryCache.delete(key);
    while (categoryCache.size >= MAX_CATEGORY_CACHE_ENTRIES) {
        const oldest = categoryCache.keys().next();
        if (oldest.done) break;
        categoryCache.delete(oldest.value);
    }
    categoryCache.set(key, {
        categories,
        expiresAt: Date.now() + ttlMs,
    });
}

function normalizeAuthModeKey(authMode: GifSearchAuthMode | boolean = "none"): GifSearchAuthMode {
    if (typeof authMode === "boolean") {
        return authMode ? "matrix_openid" : "none";
    }
    return authMode;
}

function categoryCacheKey(
    customBase: string,
    clientId?: string | null,
    authMode: GifSearchAuthMode | boolean = "none",
): string {
    return `${clientId ?? ""}\u001f${normalizeAuthModeKey(authMode)}\u001f${customBase}`;
}

export function readCachedGifCategories(
    customSearchUrl: string | null,
    clientId?: string | null,
    authMode: GifSearchAuthMode | boolean = "none",
): GifCategory[] | null {
    const customBase = normalizeCustomSearchUrl(customSearchUrl);
    if (!customBase) return null;
    const key = categoryCacheKey(customBase, clientId, authMode);
    const entry = categoryCache.get(key);
    if (!entry) return null;
    if (Date.now() >= entry.expiresAt) {
        categoryCache.delete(key);
        return null;
    }
    return entry.categories;
}

export async function fetchGifCategories(
    customSearchUrl: string | null,
    clientId?: string | null,
    authMode: GifSearchAuthMode | boolean = "none",
): Promise<GifCategory[]> {
    const customBase = normalizeCustomSearchUrl(customSearchUrl);
    if (!customBase) return [];

    const key = categoryCacheKey(customBase, clientId, authMode);
    const cached = readCachedGifCategories(customSearchUrl, clientId, authMode);
    if (cached !== null) return cached;

    const existing = inFlightCategoryRequests.get(key);
    if (existing) return existing;

    const startGeneration = categoryCacheGeneration;
    const startClientGeneration = getCategoryClientGeneration(clientId);

    const request = (async (): Promise<GifCategory[]> => {
        try {
            const response = await fetchGifSearchJson(customBase, { kind: "categories" }, clientId);
            if (!response.ok) {
                if (
                    isCategoryGenerationCurrent(clientId, startGeneration, startClientGeneration)
                    && (response.status === 404 || response.status === 405 || response.status === 501)
                ) {
                    writeCategoryCache(key, [], CATEGORIES_UNSUPPORTED_TTL_MS);
                }
                return [];
            }

            const payload = await response.json() as { tags?: unknown };
            if (!Array.isArray(payload?.tags)) {
                return [];
            }

            const seen = new Set<string>();
            const categories: GifCategory[] = [];
            for (const rawEntry of payload.tags) {
                if (!rawEntry || typeof rawEntry !== "object") continue;
                const parsed = parseTenorCategory(rawEntry as Record<string, unknown>);
                if (!parsed) continue;
                const dedupeKey = parsed.searchTerm.toLowerCase();
                if (seen.has(dedupeKey)) continue;
                seen.add(dedupeKey);
                categories.push(parsed);
                if (categories.length >= MAX_CATEGORIES) break;
            }

            if (
                isCategoryGenerationCurrent(clientId, startGeneration, startClientGeneration)
                && categories.length > 0
            ) {
                const allHaveImages = categories.every((category) => category.imageUrl !== null);
                writeCategoryCache(
                    key,
                    categories,
                    allHaveImages ? CATEGORIES_WARM_TTL_MS : CATEGORIES_WARMING_TTL_MS,
                );
            }
            return categories;
        } catch {
            return [];
        }
    })();

    inFlightCategoryRequests.set(key, request);
    void request.finally(() => {
        if (inFlightCategoryRequests.get(key) === request) {
            inFlightCategoryRequests.delete(key);
        }
    });
    return request;
}

function extractPositiveDims(format: Record<string, unknown>): [number, number] | null {
    const dims = Array.isArray(format.dims) ? format.dims : null;
    const width = typeof dims?.[0] === "number" && Number.isFinite(dims[0]) && dims[0] > 0 ? dims[0] : null;
    const height = typeof dims?.[1] === "number" && Number.isFinite(dims[1]) && dims[1] > 0 ? dims[1] : null;
    return width && height ? [width, height] : null;
}

function isStrictlySmallerPositiveSize(candidateSize: number, baselineSize: number): boolean {
    return (
        Number.isFinite(candidateSize)
        && candidateSize > 0
        && Number.isFinite(baselineSize)
        && candidateSize < baselineSize
    );
}

interface ValidTenorFormat {
    format: Record<string, unknown>;
    url: string;
    size: number;
}

function pickValidTenorFormat(
    candidates: ReadonlyArray<Record<string, unknown> | undefined>,
): ValidTenorFormat | null {
    for (const candidate of candidates) {
        if (!candidate || typeof candidate.url !== "string") continue;
        const url = normalizeProxyableRemoteAnimatedImageUrl(candidate.url);
        if (!url) continue;
        const size = typeof candidate.size === "number" && Number.isFinite(candidate.size)
            ? candidate.size
            : Number.POSITIVE_INFINITY;
        return { format: candidate, url, size };
    }
    return null;
}

export interface GifSearchResponse {
    results: GifSearchResult[];
    next: string | null;
}

export function dedupeGifResults(results: GifSearchResult[]): GifSearchResult[] {
    const seen = new Set<string>();
    return results.filter((result) => {
        const key = result.fullResUrl;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
}

export function normalizeCustomSearchUrl(value: string | null): string | null {
    return typeof value === "string" ? (parseHttpsGifSearchBaseUrl(value)?.baseUrl ?? null) : null;
}

export function parseTenorResult(result: Record<string, unknown>): GifSearchResult | null {
    if (typeof result.type === "string" && result.type.trim().toLowerCase() === "ad") {
        return null;
    }
    const mediaFormats = result.media_formats;
    if (!mediaFormats || typeof mediaFormats !== "object") return null;
    const formats = mediaFormats as Record<string, Record<string, unknown> | undefined>;

    let preview = pickValidTenorFormat([
        formats.tinygif,
        formats.nanogif,
        formats.mediumgif,
        formats.gif,
        formats.webp,
    ]);
    const validGif = pickValidTenorFormat([formats.gif]);
    const validMediumGif = pickValidTenorFormat([formats.mediumgif]);
    const validWebp = pickValidTenorFormat([formats.webp]);
    let fullRes = validGif ?? validMediumGif ?? validWebp;
    if (!preview || !fullRes) return null;

    if (validGif && Number.isFinite(validGif.size) && validGif.size > 3_000_000 && validMediumGif) {
        fullRes = validMediumGif;
    }

    const baseFullRes = fullRes;
    if (validWebp && isStrictlySmallerPositiveSize(validWebp.size, fullRes.size)) {
        fullRes = validWebp;
    }
    if (validWebp && isStrictlySmallerPositiveSize(validWebp.size, preview.size)) {
        preview = validWebp;
    }

    const mimeType: "image/gif" | "image/webp" = remoteAnimatedImageMimeType(fullRes.url);
    const resolvedDims = (
        extractPositiveDims(fullRes.format)
        ?? extractPositiveDims(baseFullRes.format)
        ?? (validGif ? extractPositiveDims(validGif.format) : null)
        ?? (validMediumGif ? extractPositiveDims(validMediumGif.format) : null)
        ?? (validWebp ? extractPositiveDims(validWebp.format) : null)
    );
    if (!resolvedDims) return null;
    const [width, height] = resolvedDims;

    return {
        previewUrl: preview.url,
        fullResUrl: fullRes.url,
        width,
        height,
        mimeType,
    };
}

function gifSearchHttpErrorMessage(status: number, authMode: GifSearchAuthMode): string {
    if (status === 401) {
        if (authMode === "matrix_openid") {
            return "GIF search authentication failed. Check that your Matrix account is allowed by this endpoint.";
        }
        if (authMode === "api_key") {
            return "GIF search API key was rejected by this endpoint. Check your API key in Settings.";
        }
        return "GIF search endpoint requires authentication. Configure an API key or enable Matrix authentication in Settings.";
    }
    if (status === 403) {
        if (authMode === "api_key") {
            return "GIF search API key is not authorized for this endpoint. Check your API key in Settings.";
        }
        if (authMode === "matrix_openid") {
            return "Your Matrix account is not authorized by this GIF search endpoint.";
        }
    }
    if (status === 429) {
        return "GIF search is rate-limited (status 429). Please try again shortly.";
    }
    return `GIF search failed with status ${status}`;
}

export async function searchGifs(
    query: string,
    customSearchUrl: string | null,
    pos?: string | null,
    authOptions?: GifSearchAuthOptions,
): Promise<GifSearchResponse> {
    const trimmedQuery = query.trim();
    if (!trimmedQuery) return { results: [], next: null };

    const customBase = normalizeCustomSearchUrl(customSearchUrl);
    if (!customBase) {
        throw new Error("Configure a custom Tenor-compatible GIF search URL in Settings.");
    }
    const endpoint = {
        kind: "search" as const,
        query: trimmedQuery,
        limit: MAX_RESULTS_PER_PAGE,
        pos: pos?.trim() || null,
    };
    const response = await fetchGifSearchJson(customBase, endpoint, authOptions?.clientId);

    if (!response.ok) {
        throw new Error(gifSearchHttpErrorMessage(response.status, response.authMode));
    }

    const payload = await response.json() as { results?: unknown[]; next?: unknown };
    const results = dedupeGifResults((payload.results ?? [])
        .flatMap((entry) => {
            if (!entry || typeof entry !== "object") return [];
            const parsed = parseTenorResult(entry as Record<string, unknown>);
            return parsed ? [parsed] : [];
        }));

    const next = typeof payload.next === "string" && payload.next.trim() !== ""
        ? payload.next.trim()
        : null;

    return {
        results,
        next,
    };
}

export function filenameFromUrl(value: string): string {
    try {
        const url = new URL(value);
        const lastSegment = url.pathname.split("/").filter(Boolean).at(-1);
        if (!lastSegment) return value;
        return decodeURIComponent(lastSegment);
    } catch {
        return value;
    }
}
