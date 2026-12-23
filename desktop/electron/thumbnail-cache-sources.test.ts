import { describe, expect, it, vi } from "vitest";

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
  loadThumbnailBytes,
  registerEncryptedThumbnailSource, clearEncryptedThumbnailSourcesForClient,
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
