import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  app: {
    getPath: () => "/tmp",
  },
  nativeImage: {
    createFromBuffer: () => {
      throw new Error("Plain Matrix thumbnails must not use local image processing");
    },
  },
}));

import {
  CachedThumbnailFailureError,
  clearEncryptedThumbnailSourcesForClient,
  clearThumbnailFetchStateForClient,
  loadThumbnailBytes,
  registerEncryptedThumbnailSource,
  type SidecarInvoke,
} from "./thumbnail-cache-sources";
import type { ThumbnailCacheRequest } from "./thumbnail-cache-registry";

vi.mock("./remote-image-service", () => ({ runRemoteImage: (_request: unknown, bytes: Buffer) => Promise.resolve(bytes) }));

const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

function plainThumbnailRequest(): ThumbnailCacheRequest {
  return {
    animated: false,
    clientId: "client-1",
    encryptedSourceToken: null,
    expectedMimeType: null,
    height: 96,
    method: "crop",
    originalSource: "mxc://matrix.example.org/avatar",
    purpose: "avatar",
    source: "mxc://matrix.example.org/avatar",
    sourceKind: "plain",
    width: 96,
  };
}

describe("plain Matrix thumbnail loading", () => {
  it("delegates every request to the SDK-owned media cache", async () => {
    const sidecarInvoke = vi.fn<SidecarInvoke>(async () => ({
      data: PNG_BYTES.toString("base64"),
      mimeType: "image/png",
    }));
    const request = plainThumbnailRequest();

    const first = await loadThumbnailBytes(request, sidecarInvoke);
    const second = await loadThumbnailBytes(request, sidecarInvoke);

    expect(first).toEqual({ bytes: PNG_BYTES, mimeType: "image/png" });
    expect(second).toEqual(first);
    expect(sidecarInvoke).toHaveBeenCalledTimes(2);
    expect(sidecarInvoke).toHaveBeenNthCalledWith(1, "fetch_media_thumbnail", {
      animated: false,
      clientId: "client-1",
      height: 96,
      method: "crop",
      url: "mxc://matrix.example.org/avatar",
      width: 96,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    clearThumbnailFetchStateForClient("client-1");
    clearThumbnailFetchStateForClient("alice");
  });

  it("coalesces concurrent identical thumbnail requests into one sidecar call", async () => {
    let resolveSidecar!: (value: { data: string; mimeType: string }) => void;
    const sidecarInvoke = vi.fn<SidecarInvoke>(
      () =>
        new Promise((resolve) => {
          resolveSidecar = resolve;
        }),
    );
    const request = plainThumbnailRequest();

    const first = loadThumbnailBytes(request, sidecarInvoke);
    const second = loadThumbnailBytes(request, sidecarInvoke);
    expect(sidecarInvoke).toHaveBeenCalledTimes(1);

    resolveSidecar({ data: PNG_BYTES.toString("base64"), mimeType: "image/png" });
    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult).toEqual({ bytes: PNG_BYTES, mimeType: "image/png" });
    expect(secondResult).toEqual(firstResult);
  });

  it("negatively caches thumbnail failures for 60s (or retryAfterMs) and clears on client invalidation", async () => {
    vi.useFakeTimers();
    const request = {
      ...plainThumbnailRequest(),
      source: "mxc://dead.example.org/avatar",
      originalSource: "mxc://dead.example.org/avatar",
    };
    const sidecarInvoke = vi.fn<SidecarInvoke>().mockRejectedValue({
      kind: "MatrixApi",
      httpStatusCode: 502,
      message: "Bad Gateway",
    });

    await expect(loadThumbnailBytes(request, sidecarInvoke)).rejects.toMatchObject({
      httpStatusCode: 502,
    });
    expect(sidecarInvoke).toHaveBeenCalledTimes(1);

    // Subsequent call within 60s fails immediately from negative cache.
    await vi.advanceTimersByTimeAsync(59_999);
    await expect(loadThumbnailBytes(request, sidecarInvoke)).rejects.toBeInstanceOf(
      CachedThumbnailFailureError,
    );
    expect(sidecarInvoke).toHaveBeenCalledTimes(1);

    // After 60s, retries and honors longer retryAfterMs.
    sidecarInvoke.mockRejectedValueOnce({
      kind: "MatrixApi",
      httpStatusCode: 429,
      retryAfterMs: 120_000,
      message: "Rate limited",
    });
    await vi.advanceTimersByTimeAsync(1);
    await expect(loadThumbnailBytes(request, sidecarInvoke)).rejects.toMatchObject({
      httpStatusCode: 429,
    });
    expect(sidecarInvoke).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(119_999);
    await expect(loadThumbnailBytes(request, sidecarInvoke)).rejects.toBeInstanceOf(
      CachedThumbnailFailureError,
    );
    expect(sidecarInvoke).toHaveBeenCalledTimes(2);

    // Invalidation immediately clears the negative cache entry.
    clearThumbnailFetchStateForClient("client-1");
    sidecarInvoke.mockResolvedValueOnce({
      data: PNG_BYTES.toString("base64"),
      mimeType: "image/png",
    });
    const recovered = await loadThumbnailBytes(request, sidecarInvoke);
    expect(recovered).toEqual({ bytes: PNG_BYTES, mimeType: "image/png" });
    expect(sidecarInvoke).toHaveBeenCalledTimes(3);
  });

  it("prevents an in-flight failure during clearThumbnailFetchStateForClient from poisoning the next session", async () => {
    const request: ThumbnailCacheRequest = {
      ...plainThumbnailRequest(),
      source: "mxc://dead.example.org/race",
      originalSource: "mxc://dead.example.org/race",
    };
    let rejectFirst!: (error: unknown) => void;
    const sidecarInvoke = vi.fn<SidecarInvoke>()
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectFirst = reject;
          }),
      )
      .mockResolvedValueOnce({
        data: PNG_BYTES.toString("base64"),
        mimeType: "image/png",
      });

    const firstPromise = loadThumbnailBytes(request, sidecarInvoke);
    clearThumbnailFetchStateForClient("client-1");
    rejectFirst({ kind: "MatrixApi", httpStatusCode: 502, message: "Bad Gateway" });
    await expect(firstPromise).rejects.toMatchObject({ httpStatusCode: 502 });

    const second = await loadThumbnailBytes(request, sidecarInvoke);
    expect(second).toEqual({ bytes: PNG_BYTES, mimeType: "image/png" });
    expect(sidecarInvoke).toHaveBeenCalledTimes(2);
  });
});

it("keeps encrypted thumbnails account-scoped in memory and revokes in-flight loads", async () => {
  const sourceJson = JSON.stringify({ file: { url: "mxc://matrix.example.org/secret" } });
  const { token } = registerEncryptedThumbnailSource("alice", sourceJson);
  const request: ThumbnailCacheRequest = { ...plainThumbnailRequest(), clientId: "alice", sourceKind: "encrypted", encryptedSourceToken: token };
  const sidecar = vi.fn<SidecarInvoke>(async () => ({ data: PNG_BYTES.toString("base64"), mimeType: "image/png" }));
  await expect(loadThumbnailBytes({ ...request, clientId: "bob" }, sidecar)).rejects.toThrow();
  expect(sidecar).not.toHaveBeenCalled();
  await loadThumbnailBytes(request, sidecar);
  await loadThumbnailBytes(request, sidecar);
  expect(sidecar).toHaveBeenCalledTimes(1);
  clearEncryptedThumbnailSourcesForClient("alice");
  await expect(loadThumbnailBytes(request, sidecar)).rejects.toThrow();
  const fresh = registerEncryptedThumbnailSource("alice", JSON.stringify({ file: { url: "mxc://matrix.example.org/other" } }));
  const inFlight = loadThumbnailBytes({ ...request, encryptedSourceToken: fresh.token, source: fresh.token }, sidecar);
  clearEncryptedThumbnailSourcesForClient("alice");
  await expect(inFlight).rejects.toThrow();
});
