import { act } from "react";
import { vi } from "vitest";
import type {
    LoadRemoteAnimatedImageOptions,
    RemoteAnimatedImageResult,
} from "@/core/platform/remote-animated-image";

const SAMPLE_GIF_BYTES = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);

export function tenorResult(
    query: string,
    previewOrigin = "https://tenor.test",
    fullOrigin = "https://gif.test",
) {
    return {
        media_formats: {
            tinygif: { url: `${previewOrigin}/${query}-preview.gif`, size: 1 },
            gif: {
                url: `${fullOrigin}/${query}-full.gif`,
                dims: [320, 180],
                size: 120000,
            },
        },
    };
}

export function stubRemoteAnimatedImageProxy(
    handler?: (
        url: string,
        options?: LoadRemoteAnimatedImageOptions,
    ) => Promise<RemoteAnimatedImageResult>,
) {
    const loadRemoteAnimatedImage = vi.fn(
        handler ?? (async (url: string): Promise<RemoteAnimatedImageResult> => ({
            ok: true,
            bytes: new TextEncoder().encode(`GIF89a:${url}`),
            mimeType: url.toLowerCase().endsWith(".webp") ? "image/webp" : "image/gif",
        })),
    );
    const target = window as unknown as {
        electronAPI?: Record<string, unknown>;
    };
    target.electronAPI = {
        ...target.electronAPI,
        loadRemoteAnimatedImage,
    };
    return loadRemoteAnimatedImage;
}

export function sampleGifResult(mimeType: "image/gif" | "image/webp" = "image/gif"): RemoteAnimatedImageResult {
    return {
        ok: true,
        bytes: SAMPLE_GIF_BYTES,
        mimeType,
    };
}

export function clearRemoteAnimatedImageProxy() {
    const target = window as unknown as { electronAPI?: Partial<Window["electronAPI"]> };
    delete target.electronAPI;
}

import type {
    AuthenticatedGifSearchResponse,
    GifSearchEndpointKind,
} from "@/core/types";

export function stubGifSearch(
    fetchGifSearchMock: ReturnType<typeof vi.fn>,
) {
    fetchGifSearchMock.mockImplementation(
        async (
            _clientId: string | null,
            _expectedBaseUrl: string,
            endpoint: GifSearchEndpointKind,
        ): Promise<AuthenticatedGifSearchResponse> => {
            if (endpoint.kind === "categories") {
                return {
                    outcome: "response",
                    status: 200,
                    body: JSON.stringify({ tags: [] }),
                    authMode: "none",
                };
            }
            return {
                outcome: "response",
                status: 200,
                body: JSON.stringify({
                    next: null,
                    results: [tenorResult(endpoint.query || "unknown")],
                }),
                authMode: "none",
            };
        },
    );
    return fetchGifSearchMock;
}

export function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((innerResolve) => {
        resolve = innerResolve;
    });

    return { promise, resolve };
}

export async function typeInto(input: HTMLInputElement, value: string) {
    const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    valueSetter?.call(input, value);

    await act(async () => {
        input.dispatchEvent(new Event("input", { bubbles: true }));
    });
}
