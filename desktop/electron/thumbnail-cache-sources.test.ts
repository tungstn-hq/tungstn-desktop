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
  UnsupportedThumbnailMediaTypeError,
  clearEncryptedThumbnailSourcesForClient,
  clearThumbnailFetchStateForClient,
  loadThumbnailBytes,
  parseThumbnailCacheRequest,
  registerEncryptedThumbnailSource,
  type SidecarInvoke,
} from "./thumbnail-cache-sources";
import {
  MAX_EMOTICON_THUMBNAIL_BYTES,
  type ThumbnailCacheRequest,
} from "./thumbnail-cache-registry";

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

describe("emoticon thumbnail hardening", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    clearThumbnailFetchStateForClient("client-1");
  });

  it("caps purpose=emoticon thumbnail dimensions at 256x256 in parser and loader", async () => {
    const valid = parseThumbnailCacheRequest(
      "tungstn-media-cache://thumbnail?clientId=client-1&source=mxc%3A%2F%2Fexample.org%2Femoji&width=256&height=256&method=scale&purpose=emoticon",
    );
    expect(valid).not.toBeNull();
    expect(valid?.purpose).toBe("emoticon");

    expect(parseThumbnailCacheRequest(
      "tungstn-media-cache://thumbnail?clientId=client-1&source=mxc%3A%2F%2Fexample.org%2Femoji&width=257&height=128&method=scale&purpose=emoticon",
    )).toBeNull();
    expect(parseThumbnailCacheRequest(
      "tungstn-media-cache://thumbnail?clientId=client-1&source=mxc%3A%2F%2Fexample.org%2Femoji&width=128&height=257&method=scale&purpose=emoticon",
    )).toBeNull();

    // Non-emoticon purposes retain larger dimensions.
    expect(parseThumbnailCacheRequest(
      "tungstn-media-cache://thumbnail?clientId=client-1&source=mxc%3A%2F%2Fexample.org%2Fphoto&width=800&height=600&method=scale&purpose=timeline-image-preview",
    )).not.toBeNull();

    const sidecarInvoke = vi.fn<SidecarInvoke>();
    await expect(loadThumbnailBytes({
      ...plainThumbnailRequest(),
      purpose: "emoticon",
      width: 512,
      height: 128,
    }, sidecarInvoke)).rejects.toThrow("Emoticon thumbnail dimensions exceed limit");
    expect(sidecarInvoke).not.toHaveBeenCalled();
  });

  it("enforces <= 8 MiB before full base64 decode and strict raster MIME on purpose=emoticon", async () => {
    const fromSpy = vi.spyOn(Buffer, "from");
    const oversizedBase64 = "A".repeat(4 * Math.ceil(MAX_EMOTICON_THUMBNAIL_BYTES / 3) + 4);
    const sidecarInvoke = vi.fn<SidecarInvoke>().mockResolvedValueOnce({
      data: oversizedBase64,
      mimeType: "image/png",
    });

    await expect(loadThumbnailBytes({
      ...plainThumbnailRequest(),
      purpose: "emoticon",
      source: "mxc://example.org/huge",
      originalSource: "mxc://example.org/huge",
    }, sidecarInvoke)).rejects.toThrow("Emoticon thumbnail exceeds byte limit");
    expect(fromSpy).not.toHaveBeenCalledWith(oversizedBase64, "base64");
    expect(sidecarInvoke).toHaveBeenLastCalledWith("fetch_emoticon_thumbnail", {
      animated: false,
      clientId: "client-1",
      height: 96,
      method: "crop",
      url: "mxc://example.org/huge",
      width: 96,
    });

    const nonRasterPayloads = [
      ["svg", Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'></svg>")],
      ["html", Buffer.from("<!doctype html><html></html>")],
      ["avif", Buffer.from("\x00\x00\x00\x10ftypavif\x00\x00\x00\x00", "latin1")],
      ["mp4", Buffer.from("\x00\x00\x00\x14ftypisom\x00\x00\x00\x00mp41", "latin1")],
      ["bin", Buffer.from([1, 2, 3, 4, 5, 6])],
    ] as const;

    for (const [id, payload] of nonRasterPayloads) {
      sidecarInvoke.mockResolvedValueOnce({
        data: payload.toString("base64"),
        mimeType: "image/png",
      });
      await expect(loadThumbnailBytes({
        ...plainThumbnailRequest(),
        purpose: "emoticon",
        expectedMimeType: "image/png",
        source: `mxc://example.org/${id}`,
        originalSource: `mxc://example.org/${id}`,
      }, sidecarInvoke)).rejects.toBeInstanceOf(UnsupportedThumbnailMediaTypeError);
      expect(sidecarInvoke).toHaveBeenLastCalledWith("fetch_emoticon_thumbnail", {
        animated: false,
        clientId: "client-1",
        height: 96,
        method: "crop",
        url: `mxc://example.org/${id}`,
        width: 96,
      });
    }

    // Cached 415 failure stays scoped to purpose=emoticon and does not poison timeline-image-preview.
    await expect(loadThumbnailBytes({
      ...plainThumbnailRequest(),
      purpose: "emoticon",
      source: "mxc://example.org/avif",
      originalSource: "mxc://example.org/avif",
    }, sidecarInvoke)).rejects.toMatchObject({ status: 415 });

    sidecarInvoke.mockResolvedValueOnce({
      data: Buffer.from("\x00\x00\x00\x10ftypavif\x00\x00\x00\x00", "latin1").toString("base64"),
      mimeType: "image/avif",
    });
    const previewResult = await loadThumbnailBytes({
      ...plainThumbnailRequest(),
      purpose: "timeline-image-preview",
      source: "mxc://example.org/avif",
      originalSource: "mxc://example.org/avif",
    }, sidecarInvoke);
    expect(previewResult.mimeType).toBe("image/avif");
    expect(sidecarInvoke).toHaveBeenLastCalledWith("fetch_media_thumbnail", {
      animated: false,
      clientId: "client-1",
      height: 96,
      method: "crop",
      url: "mxc://example.org/avif",
      width: 96,
    });
  });

  it("negatively caches post-fetch validation failures on encrypted emoticon thumbnails", async () => {
    const sourceJson = JSON.stringify({ file: { url: "mxc://matrix.example.org/encrypted-svg" } });
    const { token } = registerEncryptedThumbnailSource("client-1", sourceJson);
    const svgBase64 = Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'></svg>").toString("base64");
    const sidecarInvoke = vi.fn<SidecarInvoke>().mockResolvedValue({
      data: svgBase64,
      mimeType: "image/png",
    });
    const request: ThumbnailCacheRequest = {
      ...plainThumbnailRequest(),
      purpose: "emoticon",
      sourceKind: "encrypted",
      encryptedSourceToken: token,
      source: `encrypted:${token}`,
      originalSource: `encrypted:${token}`,
    };

    try {
      await expect(loadThumbnailBytes(request, sidecarInvoke)).rejects.toBeInstanceOf(
        UnsupportedThumbnailMediaTypeError,
      );
      expect(sidecarInvoke).toHaveBeenCalledTimes(1);

      // Repeated load hits negative cache (415) without re-invoking sidecar decrypt.
      await expect(loadThumbnailBytes(request, sidecarInvoke)).rejects.toMatchObject({
        name: "CachedThumbnailFailureError",
        status: 415,
      });
      expect(sidecarInvoke).toHaveBeenCalledTimes(1);
    } finally {
      clearEncryptedThumbnailSourcesForClient("client-1");
    }
  });
});
