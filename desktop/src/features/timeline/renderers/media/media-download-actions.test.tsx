// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MediaDownloadActions } from "./media-download-actions";
import type { MediaDownloadController } from "./use-media-download";

function makeDownloadController(filename: string): MediaDownloadController {
  return {
    downloadStatus: {
      downloaded: true,
      filename,
      path: `/downloads/${filename}`,
    },
    isBusy: false,
    isDownloading: false,
    unavailable: false,
    handlePrimaryAction: vi.fn(),
    handleShowDownloaded: vi.fn(),
  } as unknown as MediaDownloadController;
}

describe("MediaDownloadActions reveal-only alignment", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("renders only Show in folder for reveal-only executable formats", async () => {
    for (const filename of ["payload.terminal", "installer.msix", "script.py", "archive.deb"]) {
      await act(async () => {
        root.render(createElement(MediaDownloadActions, {
          download: makeDownloadController(filename),
        }));
      });

      const primary = container.querySelector<HTMLButtonElement>("[data-media-download-action='true']");
      expect(primary?.getAttribute("aria-label"), filename).toBe("Show in folder");
      expect(container.querySelector("[data-media-show-in-folder='true']"), filename).toBeNull();
    }
  });

  it("renders Open and Show in folder for allowlisted passive files", async () => {
    for (const filename of ["photo.png", "report.pdf", "clip.mp4"]) {
      await act(async () => {
        root.render(createElement(MediaDownloadActions, {
          download: makeDownloadController(filename),
        }));
      });

      const primary = container.querySelector<HTMLButtonElement>("[data-media-download-action='true']");
      expect(primary?.getAttribute("aria-label"), filename).toBe("Open");
      expect(container.querySelector("[data-media-show-in-folder='true']"), filename).not.toBeNull();
    }
  });
});
