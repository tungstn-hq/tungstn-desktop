import { afterEach, describe, expect, it, vi } from "vitest";
import { resetRegisteredActiveWorkspaceState } from "@/stores/active-workspace-reset-registry";
import type { GifSearchResult } from "./gif-picker";
import {
    clearGifCategoryCache,
    dedupeGifResults,
    fetchGifCategories,
    filenameFromUrl,
    normalizeCustomSearchUrl,
    parseTenorCategory,
    parseTenorResult,
    readCachedGifCategories,
    searchGifs,
} from "./gif-picker-search";

const fetchGifSearchMock = vi.hoisted(() => vi.fn());

vi.mock("@/core/bridge/media", () => ({
    fetchGifSearch: fetchGifSearchMock,
}));

function result(fullResUrl: string): GifSearchResult {
    return {
        fullResUrl,
        height: 180,
        mimeType: "image/gif",
        previewUrl: `${fullResUrl}?preview=1`,
        width: 320,
    };
}

function tenorResult(overrides: Record<string, unknown> = {}) {
    return {
        media_formats: {
            tinygif: { url: "https://gif.test/preview.gif", size: 1000 },
            gif: {
                url: "https://gif.test/full.gif",
                dims: [320, 180],
                size: 4_000_000,
            },
            mediumgif: {
                url: "https://gif.test/medium.gif",
                dims: [240, 135],
                size: 500_000,
            },
            webp: {
                url: "https://gif.test/full.webp",
                dims: [320, 180],
                size: 250_000,
            },
        },
        ...overrides,
    };
}

describe("gif picker search helpers", () => {
    afterEach(() => {
        clearGifCategoryCache();
        fetchGifSearchMock.mockReset();
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    it("normalizes supported custom endpoint URLs", () => {
        expect(normalizeCustomSearchUrl(" https://tenor.test/// ")).toBe("https://tenor.test");
        expect(normalizeCustomSearchUrl("https://TENOR.TEST:443/a/b/../gif///")).toBe("https://tenor.test/a/gif");
        expect(normalizeCustomSearchUrl("http://LOCALHOST:80/gif/")).toBeNull();
        expect(normalizeCustomSearchUrl("http://localhost:8080/gif/")).toBeNull();
        expect(normalizeCustomSearchUrl("http://127.0.0.1/gif/")).toBeNull();
        expect(normalizeCustomSearchUrl("https://127.0.0.1/gif/")).toBeNull();
        expect(normalizeCustomSearchUrl("https://192.168.1.1/gif/")).toBeNull();
        expect(normalizeCustomSearchUrl("https://intranet/gif/")).toBeNull();
        expect(normalizeCustomSearchUrl("https://user:pass@tenor.test")).toBeNull();
        expect(normalizeCustomSearchUrl("https://tenor.test?q=1")).toBeNull();
        expect(normalizeCustomSearchUrl("https://tenor.test#frag")).toBeNull();
        expect(normalizeCustomSearchUrl("ftp://tenor.test")).toBeNull();
        expect(normalizeCustomSearchUrl(null)).toBeNull();
    });

    it("deduplicates results by full-resolution URL", () => {
        expect(dedupeGifResults([
            result("https://gif.test/a.gif"),
            result("https://gif.test/a.gif"),
            result("https://gif.test/b.gif"),
        ])).toHaveLength(2);
    });

    it("parses Tenor media formats with smaller webp fallbacks", () => {
        expect(parseTenorResult(tenorResult())).toEqual({
            fullResUrl: "https://gif.test/full.webp",
            height: 180,
            mimeType: "image/webp",
            previewUrl: "https://gif.test/preview.gif",
            width: 320,
        });
    });

    it("rejects cleartext http:// and non-animated-image results", () => {
        expect(parseTenorResult({
            media_formats: {
                tinygif: { url: "http://orig07.deviantart.net/preview.gif", size: 1 },
                gif: { url: "http://orig07.deviantart.net/full.gif", dims: [320, 180], size: 10_000 },
            },
        })).toBeNull();

        expect(parseTenorResult({
            media_formats: {
                tinygif: { url: "https://gif.test/preview.mp4", size: 1 },
                gif: { url: "https://gif.test/full.mp4", dims: [320, 180], size: 10_000 },
            },
        })).toBeNull();
    });

    it("falls back to valid preview/fullRes formats and ignores invalid smaller webp candidates", () => {
        expect(parseTenorResult({
            media_formats: {
                tinygif: { url: "http://insecure.test/tiny.gif", size: 50 },
                nanogif: { url: "https://gif.test/nano.gif#frag", size: 200 },
                gif: { url: "https://gif.test/full.gif#section", dims: [320, 180], size: 100_000 },
                webp: { url: "http://insecure.test/small.webp", dims: [320, 180], size: 10 },
            },
        })).toEqual({
            fullResUrl: "https://gif.test/full.gif",
            height: 180,
            mimeType: "image/gif",
            previewUrl: "https://gif.test/nano.gif",
            width: 320,
        });

        expect(parseTenorResult({
            media_formats: {
                gif: { url: "https://gif.test:8443/full.gif", dims: [320, 180], size: 100_000 },
                mediumgif: { url: "https://gif.test/medium.gif", dims: [240, 135], size: 50_000 },
            },
        })).toEqual({
            fullResUrl: "https://gif.test/medium.gif",
            height: 135,
            mimeType: "image/gif",
            previewUrl: "https://gif.test/medium.gif",
            width: 240,
        });

        expect(parseTenorResult({
            media_formats: {
                gif: { url: "https://gif.test/only.gif", dims: [200, 200], size: 50_000 },
            },
        })).toEqual({
            fullResUrl: "https://gif.test/only.gif",
            height: 200,
            mimeType: "image/gif",
            previewUrl: "https://gif.test/only.gif",
            width: 200,
        });
    });

    it("guards webp promotion on positive finite sizes, preserves dims fallback, and derives mimeType from URL", () => {
        // Missing gif.size should not cause a huge webp to be promoted.
        expect(parseTenorResult({
            media_formats: {
                tinygif: { url: "https://gif.test/tiny.gif", size: 500 },
                gif: { url: "https://gif.test/full.gif", dims: [300, 200] },
                webp: { url: "https://gif.test/huge.webp", dims: [300, 200], size: 50_000_000 },
            },
        })).toEqual({
            fullResUrl: "https://gif.test/full.gif",
            height: 200,
            mimeType: "image/gif",
            previewUrl: "https://gif.test/tiny.gif",
            width: 300,
        });

        // Zero or negative webp.size should not trigger promotion.
        expect(parseTenorResult({
            media_formats: {
                tinygif: { url: "https://gif.test/tiny.gif", size: 500 },
                gif: { url: "https://gif.test/full.gif", dims: [300, 200], size: 1000 },
                webp: { url: "https://gif.test/zero.webp", dims: [300, 200], size: 0 },
            },
        })?.fullResUrl).toBe("https://gif.test/full.gif");

        // Promoted webp lacking dims falls back to gif dims, and mimeType follows URL extension.
        expect(parseTenorResult({
            media_formats: {
                tinygif: { url: "https://gif.test/tiny.gif", size: 100 },
                gif: { url: "https://gif.test/full.gif", dims: [320, 240], size: 10_000 },
                webp: { url: "https://gif.test/actually.gif", size: 5_000 },
            },
        })).toEqual({
            fullResUrl: "https://gif.test/actually.gif",
            height: 240,
            mimeType: "image/gif",
            previewUrl: "https://gif.test/tiny.gif",
            width: 320,
        });
    });

    it("skips Klipy ad entries and supports webp-only media_formats fallback", () => {
        expect(parseTenorResult(tenorResult({ type: "ad" }))).toBeNull();
        expect(parseTenorResult(tenorResult({ type: " AD " }))).toBeNull();
        expect(parseTenorResult(tenorResult({ type: "gif" }))).not.toBeNull();

        expect(parseTenorResult({
            media_formats: {
                webp: {
                    url: "https://static.klipy.com/cat.webp",
                    dims: [400, 300],
                    size: 95_000,
                },
            },
        })).toEqual({
            fullResUrl: "https://static.klipy.com/cat.webp",
            height: 300,
            mimeType: "image/webp",
            previewUrl: "https://static.klipy.com/cat.webp",
            width: 400,
        });
    });

    it("searches a Tenor-compatible endpoint through Rust IPC and normalizes pagination cursors without calling global fetch", async () => {
        const fetchMock = vi.fn(() => {
            throw new Error("global fetch must not be called");
        });
        vi.stubGlobal("fetch", fetchMock);
        fetchGifSearchMock.mockResolvedValueOnce({
            outcome: "response",
            status: 200,
            authMode: "none",
            body: JSON.stringify({
                next: " cursor-2 ",
                results: [tenorResult(), tenorResult(), tenorResult({ type: "ad" })],
            }),
        });

        const response = await searchGifs(" wave ", "https://tenor.test/", "cursor-1", {
            useMatrixAuth: false,
            clientId: "alice",
        });

        expect(fetchMock).not.toHaveBeenCalled();
        expect(fetchGifSearchMock).toHaveBeenCalledWith(
            "alice",
            "https://tenor.test",
            {
                kind: "search",
                query: "wave",
                limit: 24,
                pos: "cursor-1",
            },
        );
        expect(response.next).toBe("cursor-2");
        expect(response.results).toHaveLength(1);

        // Empty or whitespace-only `next` cursors (Klipy v2 / gif-proxy) normalize to null.
        fetchGifSearchMock.mockResolvedValueOnce({
            outcome: "response",
            status: 200,
            authMode: "api_key",
            body: JSON.stringify({
                next: "",
                results: [tenorResult()],
            }),
        });
        expect((await searchGifs("wave", "https://api.klipy.com/v2", null, { clientId: "alice" })).next).toBeNull();

        fetchGifSearchMock.mockResolvedValueOnce({
            outcome: "response",
            status: 200,
            authMode: "api_key",
            body: JSON.stringify({
                next: "   ",
                results: [tenorResult()],
            }),
        });
        expect((await searchGifs("wave", "https://api.klipy.com/v2", null, { clientId: "alice" })).next).toBeNull();
    });

    it("falls back to the original string when a URL filename cannot be parsed", () => {
        expect(filenameFromUrl("not a url")).toBe("not a url");
        expect(filenameFromUrl("https://gif.test/some%20file.gif")).toBe("some file.gif");
    });

    it("parses Tenor v2 category tags and validates image URLs safely", () => {
        expect(parseTenorCategory({
            name: "#Laughing",
            searchterm: "laughing",
            image: "https://tenor.test/media/1.sig/abc.gif",
        })).toEqual({
            name: "Laughing",
            searchTerm: "laughing",
            imageUrl: "https://tenor.test/media/1.sig/abc.gif",
        });

        expect(parseTenorCategory({
            name: "Yes",
            searchterm: "yes",
            image: "http://insecure.example/yes.gif",
        })).toEqual({
            name: "Yes",
            searchTerm: "yes",
            imageUrl: null,
        });

        expect(parseTenorCategory({ name: "Empty", searchterm: "   " })).toBeNull();
    });

    it("fetches, deduplicates, caches, and workspace-resets Tenor v2 categories", async () => {
        vi.useFakeTimers();
        const fetchMock = vi.fn(() => {
            throw new Error("global fetch must not be called");
        });
        vi.stubGlobal("fetch", fetchMock);
        fetchGifSearchMock.mockResolvedValueOnce({
            outcome: "response",
            status: 200,
            authMode: "none",
            body: JSON.stringify({
                tags: [
                    { name: "Laughing", searchterm: "laughing", image: "https://tenor.test/media/1.gif" },
                    { name: "Laughing Dup", searchterm: "LAUGHING", image: "https://tenor.test/media/2.gif" },
                    { name: "Yes", searchterm: "yes", image: "https://tenor.test/media/3.gif" },
                ],
            }),
        });

        const first = await fetchGifCategories("https://tenor.test/", "alice");
        expect(first).toEqual([
            { name: "Laughing", searchTerm: "laughing", imageUrl: "https://tenor.test/media/1.gif" },
            { name: "Yes", searchTerm: "yes", imageUrl: "https://tenor.test/media/3.gif" },
        ]);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(fetchGifSearchMock).toHaveBeenCalledWith(
            "alice",
            "https://tenor.test",
            { kind: "categories" },
        );

        // Warm cache hits for 30 minutes for the same account, isolated from bob.
        expect(await fetchGifCategories("https://tenor.test", "alice")).toEqual(first);
        expect(fetchGifSearchMock).toHaveBeenCalledTimes(1);
        expect(readCachedGifCategories("https://tenor.test", "bob")).toBeNull();

        // Workspace reset clears cached categories.
        resetRegisteredActiveWorkspaceState();
        expect(readCachedGifCategories("https://tenor.test", "alice")).toBeNull();

        // Unsupported endpoints (404) return [] gracefully and briefly negative-cache.
        fetchGifSearchMock.mockResolvedValueOnce({
            outcome: "response",
            status: 404,
            authMode: "none",
            body: null,
        });
        expect(await fetchGifCategories("https://tenor.test", "alice")).toEqual([]);
        expect(await fetchGifCategories("https://tenor.test", "alice")).toEqual([]);
        expect(fetchGifSearchMock).toHaveBeenCalledTimes(2);

        vi.advanceTimersByTime(61_000);
        expect(readCachedGifCategories("https://tenor.test", "alice")).toBeNull();
    });

    it("routes all GIF requests through unified Rust IPC, surfaces authMode-aware 401/403/429 guidance, and separates auth category cache", async () => {
        const fetchMock = vi.fn(() => {
            throw new Error("global fetch must not be called");
        });
        vi.stubGlobal("fetch", fetchMock);

        fetchGifSearchMock
            .mockResolvedValueOnce({ outcome: "response", status: 401, authMode: "none", body: null })
            .mockResolvedValueOnce({ outcome: "response", status: 401, authMode: "api_key", body: null })
            .mockResolvedValueOnce({ outcome: "response", status: 401, authMode: "matrix_openid", body: null })
            .mockResolvedValueOnce({ outcome: "response", status: 403, authMode: "api_key", body: null })
            .mockResolvedValueOnce({ outcome: "response", status: 403, authMode: "matrix_openid", body: null })
            .mockResolvedValueOnce({ outcome: "response", status: 403, authMode: "none", body: null })
            .mockResolvedValueOnce({ outcome: "response", status: 429, authMode: "api_key", body: null });

        await expect(searchGifs("cats", "https://tenor.test")).rejects.toThrow(
            "GIF search endpoint requires authentication. Configure an API key or enable Matrix authentication in Settings.",
        );
        await expect(searchGifs("cats", "https://api.klipy.com/v2", null, { clientId: "alice" })).rejects.toThrow(
            "GIF search API key was rejected by this endpoint. Check your API key in Settings.",
        );
        await expect(searchGifs("cats", "https://tenor.test", null, { useMatrixAuth: true, clientId: "alice" })).rejects.toThrow(
            "GIF search authentication failed. Check that your Matrix account is allowed by this endpoint.",
        );
        await expect(searchGifs("cats", "https://api.klipy.com/v2", null, { clientId: "alice" })).rejects.toThrow(
            "GIF search API key is not authorized for this endpoint. Check your API key in Settings.",
        );
        await expect(searchGifs("cats", "https://tenor.test", null, { useMatrixAuth: true, clientId: "alice" })).rejects.toThrow(
            "Your Matrix account is not authorized by this GIF search endpoint.",
        );
        await expect(searchGifs("cats", "https://tenor.test", null, { clientId: "alice" })).rejects.toThrow(
            "GIF search failed with status 403",
        );
        await expect(searchGifs("cats", "https://api.klipy.com/v2", null, { clientId: "alice" })).rejects.toThrow(
            "rate-limited",
        );

        fetchGifSearchMock.mockClear();

        // Categories 401 is not negative-cached so toggling auth on fetches right away.
        fetchGifSearchMock.mockResolvedValueOnce({ outcome: "response", status: 401, authMode: "none", body: null });
        expect(await fetchGifCategories("https://tenor.test", "alice", false)).toEqual([]);
        expect(readCachedGifCategories("https://tenor.test", "alice", false)).toBeNull();

        fetchGifSearchMock
            .mockResolvedValueOnce({
                outcome: "response",
                status: 200,
                authMode: "matrix_openid",
                body: JSON.stringify({
                    tags: [{ name: "Wave", searchterm: "wave", image: "https://tenor.test/media/wave.gif" }],
                }),
            })
            .mockResolvedValueOnce({
                outcome: "response",
                status: 200,
                authMode: "matrix_openid",
                body: JSON.stringify({
                    results: [tenorResult()],
                    next: "2",
                }),
            });

        const authedCategories = await fetchGifCategories("https://TENOR.TEST:443/", "alice", true);
        expect(authedCategories).toEqual([
            { name: "Wave", searchTerm: "wave", imageUrl: "https://tenor.test/media/wave.gif" },
        ]);
        expect(readCachedGifCategories("https://tenor.test", "alice", false)).toBeNull();
        expect(readCachedGifCategories("https://tenor.test", "alice", true)).toEqual(authedCategories);

        const searchResult = await searchGifs("cats", "https://TENOR.TEST:443", null, {
            useMatrixAuth: true,
            clientId: "alice",
        });
        expect(searchResult.results).toHaveLength(1);
        expect(fetchGifSearchMock).toHaveBeenNthCalledWith(
            2,
            "alice",
            "https://tenor.test",
            { kind: "categories" },
        );
        expect(fetchGifSearchMock).toHaveBeenNthCalledWith(
            3,
            "alice",
            "https://tenor.test",
            { kind: "search", query: "cats", limit: 24, pos: null },
        );
        expect(fetchMock).not.toHaveBeenCalled();

        // Per-account category cache clearing removes only the specified account.
        fetchGifSearchMock.mockResolvedValueOnce({
            outcome: "response",
            status: 200,
            authMode: "matrix_openid",
            body: JSON.stringify({
                tags: [{ name: "Hi", searchterm: "hi", image: "https://tenor.test/media/hi.gif" }],
            }),
        });
        await fetchGifCategories("https://tenor.test", "bob", true);
        clearGifCategoryCache("alice");
        expect(readCachedGifCategories("https://tenor.test", "alice", true)).toBeNull();
        expect(readCachedGifCategories("https://tenor.test", "bob", true)).toHaveLength(1);
    });

    it("keys category cache distinctly across none, api_key, and matrix_openid auth modes", async () => {
        fetchGifSearchMock
            .mockResolvedValueOnce({
                outcome: "response",
                status: 200,
                authMode: "none",
                body: JSON.stringify({
                    tags: [{ name: "Public", searchterm: "public", image: "https://tenor.test/media/public.gif" }],
                }),
            })
            .mockResolvedValueOnce({
                outcome: "response",
                status: 200,
                authMode: "api_key",
                body: JSON.stringify({
                    tags: [{ name: "Klipy", searchterm: "klipy", image: "https://tenor.test/media/klipy.gif" }],
                }),
            })
            .mockResolvedValueOnce({
                outcome: "response",
                status: 200,
                authMode: "matrix_openid",
                body: JSON.stringify({
                    tags: [{ name: "Matrix", searchterm: "matrix", image: "https://tenor.test/media/matrix.gif" }],
                }),
            });

        const noneCategories = await fetchGifCategories("https://tenor.test", "alice", "none");
        const apiKeyCategories = await fetchGifCategories("https://tenor.test", "alice", "api_key");
        const matrixCategories = await fetchGifCategories("https://tenor.test", "alice", "matrix_openid");

        expect(noneCategories[0]?.searchTerm).toBe("public");
        expect(apiKeyCategories[0]?.searchTerm).toBe("klipy");
        expect(matrixCategories[0]?.searchTerm).toBe("matrix");
        expect(readCachedGifCategories("https://tenor.test", "alice", "none")).toEqual(noneCategories);
        expect(readCachedGifCategories("https://tenor.test", "alice", "api_key")).toEqual(apiKeyCategories);
        expect(readCachedGifCategories("https://tenor.test", "alice", "matrix_openid")).toEqual(matrixCategories);
        expect(fetchGifSearchMock).toHaveBeenCalledTimes(3);
    });
});
