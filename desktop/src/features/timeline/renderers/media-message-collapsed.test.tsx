// @vitest-environment happy-dom
import { createElement } from "react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanupImageMessageTestEnvironment,
  mockGetMediaDownloadStatus,
  setupImageMessageTestEnvironment,
  type ImageMessageTestEnvironment,
} from "./media-message-test-harness";
import { ImageMessage } from "./media/image-message";

describe("ImageMessage collapsed rendering", () => {
  let environment: ImageMessageTestEnvironment;

  beforeEach(() => {
    environment = setupImageMessageTestEnvironment();
  });

  afterEach(async () => {
    await cleanupImageMessageTestEnvironment(environment);
  });

  it("does not render a media placeholder while download status is unresolved", async () => {
    let resolveDownloadStatus!: (status: {
      downloaded: boolean;
      downloadedAt: null;
      filename: null;
      localUrl: null;
      size: null;
    }) => void;
    mockGetMediaDownloadStatus.mockReturnValue(new Promise((resolve) => {
      resolveDownloadStatus = resolve;
    }));

    await act(async () => {
      environment.root.render(
        createElement(ImageMessage, {
          clientId: "client-1",
          body: "reaction.gif",
          autoplayGifs: true,
          collapseImagesByDefault: true,
          url: "mxc://example.org/reaction",
          mimeType: "image/gif",
          isAnimated: true,
          width: null,
          height: null,
          previewMedia: true,
        }),
      );
      await Promise.resolve();
    });

    expect(environment.container.querySelector("[data-image-collapsed='true']")).not.toBeNull();
    expect(environment.container.querySelector("[data-timeline-media-placeholder='true']")).toBeNull();

    await act(async () => {
      resolveDownloadStatus({
        downloaded: false,
        downloadedAt: null,
        filename: null,
        localUrl: null,
        size: null,
      });
      await Promise.resolve();
    });

    expect(environment.container.querySelector("[data-image-collapsed='true']")).not.toBeNull();
    expect(environment.container.querySelector("[data-timeline-media-placeholder='true']")).toBeNull();
  });
  it("keeps disclosure state and focus synchronized across expand and collapse", async () => {
    await act(async () => environment.root.render(createElement(ImageMessage, {
      clientId: "client-1",
      body: "image.png", autoplayGifs: false, collapseImagesByDefault: true,
      url: "mxc://example.org/image", mimeType: "image/png",
      width: 200, height: 100, previewMedia: true,
    })));
    const expand = environment.container.querySelector<HTMLButtonElement>("[data-image-expand-action]")!;
    expect(expand.getAttribute("aria-expanded")).toBe("false");
    const id = expand.getAttribute("aria-controls")!;
    expect(document.getElementById(id)?.hidden).toBe(true);
    expand.focus();
    await act(async () => expand.click());
    const collapse = await vi.waitFor(() => {
      const control = environment.container.querySelector<HTMLButtonElement>("[data-image-collapse-action]");
      expect(control).not.toBeNull();
      return control!;
    });
    expect(collapse.getAttribute("aria-expanded")).toBe("true");
    expect(collapse.getAttribute("aria-controls")).toBe(id);
    expect(document.activeElement).toBe(collapse);
    await act(async () => collapse.click());
    const restored = environment.container.querySelector<HTMLButtonElement>("[data-image-expand-action]")!;
    expect(restored.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(restored);
  });

});
