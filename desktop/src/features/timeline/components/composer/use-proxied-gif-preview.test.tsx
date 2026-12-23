// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RemoteAnimatedImageResult } from "@/core/platform/remote-animated-image";
import {
  clearRemoteAnimatedImageProxy,
  deferred,
  sampleGifResult,
  stubRemoteAnimatedImageProxy,
} from "./gif-picker-test-utils";
import {
  clearProxiedGifPreviewCacheForTest,
  useProxiedGifPreview,
} from "./use-proxied-gif-preview";

function PreviewProbe({
  url,
  onError,
  clientId,
}: {
  url: string;
  onError?: (previewKey: string) => void;
  clientId?: string | null;
}) {
  const src = useProxiedGifPreview(url, onError, clientId);
  return src ? createElement("img", { src, "data-input-url": url }) : createElement("div", { "data-pending": url });
}

describe("useProxiedGifPreview security and queue invariants", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    clearProxiedGifPreviewCacheForTest();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    clearRemoteAnimatedImageProxy();
    clearProxiedGifPreviewCacheForTest();
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("trims whitespace before proxying and blocks http://, non-animated extensions, protocol-relative, or disallowed schemes from reaching IPC or <img src>", async () => {
    const proxy = stubRemoteAnimatedImageProxy();
    const onError = vi.fn();

    await act(async () => {
      root.render(createElement("div", null,
        createElement(PreviewProbe, { url: "  https://gif.test/padded.gif  ", onError }),
        createElement(PreviewProbe, { url: "http://gif.test/cleartext.gif", onError }),
        createElement(PreviewProbe, { url: "https://gif.test/not-animated.png", onError }),
        createElement(PreviewProbe, { url: "https://gif.test:8443/port.gif", onError }),
        createElement(PreviewProbe, { url: "https://127.0.0.1/loopback.gif", onError }),
        createElement(PreviewProbe, { url: "//evil.test/proto-relative.gif", onError }),
        createElement(PreviewProbe, { url: "file:///etc/passwd", onError }),
        createElement(PreviewProbe, { url: "tungstn-media-playback://emoji?sha256=abc", onError }),
      ));
    });

    await vi.waitFor(() => {
      const paddedImg = container.querySelector<HTMLImageElement>('img[data-input-url="  https://gif.test/padded.gif  "]');
      expect(paddedImg?.getAttribute("src")).toMatch(/^blob:/);
    });

    expect(proxy).toHaveBeenCalledExactlyOnceWith("https://gif.test/padded.gif");
    expect(container.querySelector('img[data-input-url="http://gif.test/cleartext.gif"]')).toBeNull();
    expect(container.querySelector('img[data-input-url="https://gif.test/not-animated.png"]')).toBeNull();
    expect(container.querySelector('img[data-input-url="https://gif.test:8443/port.gif"]')).toBeNull();
    expect(container.querySelector('img[data-input-url="https://127.0.0.1/loopback.gif"]')).toBeNull();
    expect(container.querySelector('img[data-input-url="//evil.test/proto-relative.gif"]')).toBeNull();
    expect(container.querySelector('img[data-input-url="file:///etc/passwd"]')).toBeNull();
    expect(onError).toHaveBeenCalledWith("http://gif.test/cleartext.gif");
    expect(onError).toHaveBeenCalledWith("https://gif.test/not-animated.png");
    expect(onError).toHaveBeenCalledWith("https://gif.test:8443/port.gif");
    expect(onError).toHaveBeenCalledWith("https://127.0.0.1/loopback.gif");
    expect(onError).toHaveBeenCalledWith("//evil.test/proto-relative.gif");
    expect(onError).toHaveBeenCalledWith("file:///etc/passwd");
    expect(container.querySelector('img[data-input-url="tungstn-media-playback://emoji?sha256=abc"]')?.getAttribute("src"))
      .toBe("tungstn-media-playback://emoji?sha256=abc");
  });

  it("isolates cached blob URLs across clientIds", async () => {
    const proxy = stubRemoteAnimatedImageProxy();

    await act(async () => {
      root.render(createElement("div", null,
        createElement(PreviewProbe, { url: "https://gif.test/shared.gif", clientId: "alice" }),
        createElement(PreviewProbe, { url: "https://gif.test/shared.gif", clientId: "bob" }),
      ));
    });

    await vi.waitFor(() => {
      const imgs = container.querySelectorAll<HTMLImageElement>('img[data-input-url="https://gif.test/shared.gif"]');
      expect(imgs).toHaveLength(2);
      expect(imgs[0]?.getAttribute("src")).not.toBe(imgs[1]?.getAttribute("src"));
    });

    expect(proxy).toHaveBeenCalledTimes(2);
  });

  it("deduplicates queued identical URLs via cache on dequeue and recovers slots on synchronous throws", async () => {
    const gates = new Map<string, ReturnType<typeof deferred<RemoteAnimatedImageResult>>>();
    const proxy = stubRemoteAnimatedImageProxy((url) => {
      if (url.includes("sync-throw")) {
        throw new Error("Synchronous IPC failure");
      }
      const gate = deferred<RemoteAnimatedImageResult>();
      gates.set(url, gate);
      return gate.promise;
    });
    const onError = vi.fn();

    await act(async () => {
      root.render(createElement("div", null,
        createElement(PreviewProbe, { url: "https://gif.test/sync-throw.gif", onError }),
        createElement(PreviewProbe, { url: "https://gif.test/slot-1.gif", onError }),
        createElement(PreviewProbe, { url: "https://gif.test/slot-2.gif", onError }),
        createElement(PreviewProbe, { url: "https://gif.test/slot-3.gif", onError }),
        createElement(PreviewProbe, { url: "https://gif.test/slot-4.gif", onError }),
        createElement(PreviewProbe, { url: "https://gif.test/queued-dup.gif", onError }),
        createElement(PreviewProbe, { url: "https://gif.test/queued-dup.gif", onError }),
      ));
    });

    await vi.waitFor(() => {
      expect(onError).toHaveBeenCalledWith("https://gif.test/sync-throw.gif");
      expect(gates.size).toBe(4);
    });

    // Release one active slot so the first queued duplicate runs, then finish it before the second dequeues.
    await act(async () => {
      gates.get("https://gif.test/slot-1.gif")!.resolve(sampleGifResult("image/webp"));
      await Promise.resolve();
      await Promise.resolve();
    });

    await vi.waitFor(() => {
      expect(gates.has("https://gif.test/queued-dup.gif")).toBe(true);
    });

    await act(async () => {
      gates.get("https://gif.test/queued-dup.gif")!.resolve(sampleGifResult("image/gif"));
      gates.get("https://gif.test/slot-2.gif")!.resolve(sampleGifResult("image/gif"));
      gates.get("https://gif.test/slot-3.gif")!.resolve(sampleGifResult("image/gif"));
      gates.get("https://gif.test/slot-4.gif")!.resolve(sampleGifResult("image/gif"));
      await Promise.resolve();
      await Promise.resolve();
    });

    await vi.waitFor(() => {
      const dupImgs = container.querySelectorAll('img[data-input-url="https://gif.test/queued-dup.gif"]');
      expect(dupImgs).toHaveLength(2);
    });

    const dupCalls = proxy.mock.calls.filter(([url]) => url === "https://gif.test/queued-dup.gif");
    expect(dupCalls).toHaveLength(1);
  });
});
