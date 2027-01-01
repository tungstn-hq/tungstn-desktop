// @vitest-environment happy-dom
import { createElement } from "react";
import { act } from "react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanupMediaRendererElectronApi,
  cleanupMediaRendererTestRoot,
  createMediaRendererTestRoot,
  emitMediaDownloadFinished,
  flushPromises,
  installMediaElementMocks,
  installMediaRendererElectronApi,
  installObjectUrlMock,
  mockCopyMediaDownloadFile,
  mockFetchMedia,
  mockFetchMediaSource,
  mockGetMediaDownloadStatus,
  mockOpenMediaDownload,
  mockReadMediaDownload,
  mockShowMediaDownload,
  mockStartMediaDownload,
  mockStartMediaDownloadDrag,
  resetMediaRendererMocks,
  restoreMediaElementMocks,
  restoreObjectUrlMock,
  type MediaElementMockState,
  type MediaRendererTestRoot,
  type ObjectUrlMockState,
} from "./media-message-test-harness";
import { AudioMessage } from "./media/audio-message";
import { fetchPlayableMediaBytes } from "./media/media-download-service";
import { normalizeTrackerPlaybackPosition } from "./media/tracker-audio-playback";

describe("AudioMessage", () => {
  let testRoot: MediaRendererTestRoot;
  let container: HTMLDivElement;
  let root: MediaRendererTestRoot["root"];
  let mediaElementMocks: MediaElementMockState;
  let objectUrlMock: ObjectUrlMockState;

  beforeEach(() => {
    testRoot = createMediaRendererTestRoot();
    container = testRoot.container;
    root = testRoot.root;
    resetMediaRendererMocks();
    installMediaRendererElectronApi();
    mediaElementMocks = installMediaElementMocks();
    objectUrlMock = installObjectUrlMock("blob:encrypted-image");
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await cleanupMediaRendererTestRoot(testRoot);
    restoreMediaElementMocks(mediaElementMocks);
    restoreObjectUrlMock(objectUrlMock);
    cleanupMediaRendererElectronApi();
  });

  it.each(["track.mp3", "chip.xm"])("isolates and sanitizes the filename in %s", async filename => {
    await act(async () => {
      root.render(createElement(AudioMessage, {
        clientId: "client-1", body: "\u202e" + filename, url: "mxc://example/audio", previewMedia: true,
      }));
    });
    expect(container.textContent).not.toContain("\u202e");
    expect(container.querySelector("[dir=ltr] bdi")?.textContent).toBe(filename.split(".")[0]);
  });

  it("uses an audio icon for audio fallback file messages", async () => {
    await act(async () => {
      root.render(
        createElement(AudioMessage, {
          clientId: "client-1",
          body: "voice-note.mp3",
          url: "mxc://example/audio",
          previewMedia: false,
        }),
      );
    });

    expect(container.textContent).toContain("voice-note.mp3");
    expect(container.querySelector(".lucide-audio-lines")).not.toBeNull();
    expect(container.querySelector(".lucide-paperclip")).toBeNull();
  });

  it("renders natively playable audio without fetching media bytes immediately", async () => {
    await act(async () => {
      root.render(
        createElement(AudioMessage, {
          clientId: "client-1",
          body: "voice-note.mp3",
          url: "mxc://example/audio",
          mimeType: "audio/mpeg",
          size: 2048,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();

    const audio = container.querySelector<HTMLAudioElement>("audio");
    expect(audio).not.toBeNull();
    expect(audio?.getAttribute("src")).toBeNull();
    expect(audio?.getAttribute("preload")).toBe("none");
    expect(mockFetchMedia).not.toHaveBeenCalled();
    expect(mockFetchMediaSource).not.toHaveBeenCalled();
    const playerShell = container.querySelector<HTMLElement>("[data-audio-player-shell='native']");
    expect(playerShell).not.toBeNull();
    expect(playerShell?.className).toContain("min-w-[min(20rem,100%)]");
    expect(playerShell?.className).toContain("overflow-hidden");
    expect(container.querySelector("[data-audio-download-action='true']")).not.toBeNull();
  });

  it("uses saved native audio downloads for preview and file actions", async () => {
    mockGetMediaDownloadStatus.mockResolvedValue({
      downloaded: true,
      downloadedAt: Date.now(),
      filename: "voice-note.mp3",
      localUrl: "tungstn-media-download://local/voice-note",
      size: 2048,
    });

    await act(async () => {
      root.render(
        createElement(AudioMessage, {
          clientId: "client-1",
          body: "voice-note.mp3",
          url: "mxc://example/audio",
          mimeType: "audio/mpeg",
          size: 2048,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();

    const audio = container.querySelector<HTMLAudioElement>("audio");
    expect(audio).not.toBeNull();
    expect(audio?.getAttribute("src")).toBeNull();
    expect(mockFetchMedia).not.toHaveBeenCalled();

    const play = container.querySelector<HTMLButtonElement>("button");
    await act(async () => {
      play?.click();
      await Promise.resolve();
    });
    await flushPromises();

    expect(audio?.getAttribute("src")).toBe("tungstn-media-download://local/voice-note");
    expect(mockFetchMedia).not.toHaveBeenCalled();

    const open = container.querySelector<HTMLButtonElement>("[data-audio-download-action='true']");
    const showInFolder = container.querySelector<HTMLButtonElement>("[data-audio-show-in-folder='true']");
    expect(open).not.toBeNull();
    expect(showInFolder).not.toBeNull();

    await act(async () => {
      open?.click();
      await Promise.resolve();
    });
    await act(async () => {
      showInFolder?.click();
      await Promise.resolve();
    });

    const mediaKey = mockGetMediaDownloadStatus.mock.calls[0]?.[0];
    expect(mockOpenMediaDownload).toHaveBeenCalledWith(mediaKey);
    expect(mockShowMediaDownload).toHaveBeenCalledWith(mediaKey);
  });

  it("downloads native audio previews through the shared media download flow", async () => {
    await act(async () => {
      root.render(
        createElement(AudioMessage, {
          clientId: "client-1",
          body: "voice-note.mp3",
          url: "mxc://example/audio",
          mimeType: "audio/mpeg",
          size: 2048,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();

    const download = container.querySelector<HTMLButtonElement>("[data-audio-download-action='true']");
    expect(download).not.toBeNull();
    await vi.waitFor(() => expect(download?.disabled).toBe(false));

    await act(async () => {
      download?.click();
      await Promise.resolve();
    });
    await flushPromises();

    expect(mockFetchMedia).not.toHaveBeenCalled();
    expect(mockStartMediaDownload).toHaveBeenCalledWith(expect.objectContaining({
      clientId: "client-1",
      filename: "voice-note.mp3",
      mediaKey: expect.stringMatching(/^client-1~sha256:[a-f0-9]{64}$/),
      url: "mxc://example/audio",
    }));

    const req = mockStartMediaDownload.mock.calls[0]?.[0] as { mediaKey: string };
    await act(async () => {
      emitMediaDownloadFinished({
        downloadId: "11111111-1111-4111-8111-111111111111",
        filename: "voice-note.mp3",
        localUrl: "tungstn-media-download://local/voice-note",
        mediaKey: req.mediaKey,
        size: 2048,
        state: "completed",
      });
      await Promise.resolve();
    });
  });

  it("opens native audio volume controls before muting only the clicked preview", async () => {
    await act(async () => {
      root.render(
        createElement("div", null,
          createElement(AudioMessage, {
            clientId: "client-1",
            body: "first.mp3",
            url: "mxc://example/first-audio",
            mimeType: "audio/mpeg",
            size: 2048,
            previewMedia: true,
          }),
          createElement(AudioMessage, {
            clientId: "client-1",
            body: "second.mp3",
            url: "mxc://example/second-audio",
            mimeType: "audio/mpeg",
            size: 4096,
            previewMedia: true,
          }),
        ),
      );
    });
    await flushPromises();

    const audioElements = [...container.querySelectorAll<HTMLAudioElement>("audio")];
    const volumeButtons = [...container.querySelectorAll<HTMLButtonElement>("[data-audio-volume-trigger='true']")];
    expect(audioElements).toHaveLength(2);
    expect(volumeButtons).toHaveLength(2);

    await act(async () => {
      volumeButtons[0]?.click();
      await Promise.resolve();
    });

    expect(audioElements[0]?.muted).toBe(false);
    expect(audioElements[1]?.muted).toBe(false);
    expect(volumeButtons[0]?.getAttribute("aria-pressed")).toBe("false");
    expect(document.querySelector("[data-audio-volume-slider='true'][data-orientation='vertical']")).not.toBeNull();

    await act(async () => {
      volumeButtons[0]?.click();
      await Promise.resolve();
    });

    expect(audioElements[0]?.muted).toBe(true);
    expect(audioElements[1]?.muted).toBe(false);
    expect(volumeButtons[0]?.getAttribute("aria-pressed")).toBe("true");
    expect(document.querySelector("[data-audio-volume-slider='true'][data-orientation='vertical']")).not.toBeNull();
  });

  it("loads encrypted native audio only after clicking Play", async () => {
    const sourceJson = JSON.stringify({ file: { url: "mxc://example/encrypted-audio" } });

    await act(async () => {
      root.render(
        createElement(AudioMessage, {
          clientId: "client-1",
          body: "secret.mp3",
          url: "",
          sourceJson,
          mimeType: "audio/mpeg",
          size: 2048,
          previewMedia: true,
        }),
      );
    });

    const audio = container.querySelector<HTMLAudioElement>("audio");
    expect(audio).not.toBeNull();
    expect(audio?.getAttribute("src")).toBeNull();
    expect(mockFetchMediaSource).not.toHaveBeenCalled();
    const playButton = container.querySelector<HTMLButtonElement>("button");
    await vi.waitFor(() => expect(playButton?.disabled).toBe(false));

    await act(async () => {
      playButton?.click();
      await Promise.resolve();
    });
    await flushPromises();

    expect(mockFetchMediaSource).toHaveBeenCalledWith("client-1", sourceJson);
    expect(container.querySelector<HTMLAudioElement>("audio")?.getAttribute("src")).toBe("blob:encrypted-image");
  });

  it("renders tracker module audio with the tracker player shell", async () => {
    await act(async () => {
      root.render(
        createElement(AudioMessage, {
          clientId: "client-1",
          body: "chip.xm",
          url: "mxc://example/chip",
          mimeType: "audio/x-xm",
          size: 8192,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();

    expect(container.querySelector("audio")).toBeNull();
    expect(container.textContent).toContain("chip.xm");
    expect(container.textContent).toContain("Tracker module");
    const playerShell = container.querySelector<HTMLElement>("[data-audio-player-shell='tracker']");
    expect(playerShell).not.toBeNull();
    expect(playerShell?.className).toContain("min-w-[min(20rem,100%)]");
    expect(playerShell?.className).toContain("overflow-hidden");
    await vi.waitFor(() => expect(container.textContent).toContain("Play"));
    expect(container.querySelector("input[type='range']")).toBeNull();
    expect(container.querySelector("[data-tracker-audio-seek='true']")).not.toBeNull();
    expect(container.querySelector("[data-tracker-audio-download-action='true']")).not.toBeNull();
    const volumeButton = container.querySelector<HTMLButtonElement>("[data-tracker-audio-volume-trigger='true']");
    expect(volumeButton).not.toBeNull();
    expect(volumeButton?.getAttribute("aria-pressed")).toBe("false");

    await act(async () => {
      volumeButton?.click();
      await Promise.resolve();
    });

    expect(volumeButton?.getAttribute("aria-pressed")).toBe("false");
    expect(document.querySelector("[data-tracker-audio-volume-slider='true'][data-orientation='vertical']")).not.toBeNull();

    await act(async () => {
      volumeButton?.click();
      await Promise.resolve();
    });

    expect(volumeButton?.getAttribute("aria-pressed")).toBe("true");
    expect(document.querySelector("[data-tracker-audio-volume-slider='true'][data-orientation='vertical']")).not.toBeNull();

    const loopButton = container.querySelector<HTMLButtonElement>("button[aria-label='Enable loop']");
    expect(loopButton).not.toBeNull();
    expect(loopButton?.getAttribute("aria-pressed")).toBe("false");
    await act(async () => {
      loopButton?.click();
    });
    expect(loopButton?.getAttribute("aria-pressed")).toBe("true");
    expect(mockFetchMedia).not.toHaveBeenCalled();
  });

  it("normalizes accumulated tracker loop progress into the current pass", () => {
    expect(normalizeTrackerPlaybackPosition(12, 30)).toBe(12);
    expect(normalizeTrackerPlaybackPosition(30, 30)).toBe(30);
    expect(normalizeTrackerPlaybackPosition(72, 30)).toBe(12);
    expect(normalizeTrackerPlaybackPosition(90, 30)).toBe(0);
    expect(normalizeTrackerPlaybackPosition(Number.NaN, 30)).toBe(0);
  });

  it("reads downloaded tracker audio bytes directly as Uint8Array without base64 decoding or network fetch", async () => {
    const trackerBytes = new Uint8Array([0x45, 0x78, 0x74, 0x65, 0x6e, 0x64, 0x65, 0x64, 0x00, 0xfe]);
    mockReadMediaDownload.mockResolvedValue({
      ok: true,
      bytes: trackerBytes,
      mimeType: "application/octet-stream",
    });
    const atobSpy = vi.spyOn(window, "atob");

    const mediaKey = `client-1~sha256:${"b".repeat(64)}`;
    const result = await fetchPlayableMediaBytes({
      clientId: "client-1",
      localMediaKey: mediaKey,
      localUrl: "tungstn-media-download://local/chip-xm",
      url: "mxc://example/chip",
    });

    expect(mockReadMediaDownload).toHaveBeenCalledExactlyOnceWith(mediaKey);
    expect(mockFetchMedia).not.toHaveBeenCalled();
    expect(mockFetchMediaSource).not.toHaveBeenCalled();
    expect(atobSpy).not.toHaveBeenCalled();
    expect(new Uint8Array(result.bytes)).toEqual(trackerBytes);
  });

  it("falls back to the file renderer for unsupported audio files", async () => {
    await act(async () => {
      root.render(
        createElement(AudioMessage, {
          clientId: "client-1",
          body: "recording.aiff",
          url: "mxc://example/aiff",
          mimeType: "audio/aiff",
          size: 4096,
          previewMedia: true,
        }),
      );
    });

    expect(container.querySelector("audio")).toBeNull();
    expect(container.querySelector(".lucide-audio-lines")).not.toBeNull();
    expect(container.textContent).toContain("recording.aiff");
    expect(container.textContent).toContain("Download");
  });

  it.each([
    { body: "voice-note.mp3", mimeType: "audio/mpeg", url: "mxc://example/audio-drag-native" },
    { body: "chip.xm", mimeType: "audio/x-xm", url: "mxc://example/audio-drag-tracker" },
  ])("enables native file drag-out on downloaded $body header without blocking the seek slider", async ({ body, mimeType, url }) => {
    await act(async () => {
      root.render(
        createElement(AudioMessage, {
          clientId: "client-1",
          body,
          url: `${url}-not-downloaded`,
          mimeType,
          size: 4096,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();

    expect(container.querySelector("[data-media-download-draggable='true']")).toBeNull();
    expect(mockStartMediaDownloadDrag).not.toHaveBeenCalled();

    mockGetMediaDownloadStatus.mockResolvedValue({
      downloaded: true,
      downloadedAt: Date.now(),
      filename: body,
      localUrl: `tungstn-media-download://local/${body}`,
      size: 4096,
    });
    await act(async () => {
      root.render(
        createElement(AudioMessage, {
          clientId: "client-1",
          body,
          url,
          mimeType,
          size: 4096,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();

    const draggableHeader = await vi.waitFor(() => {
      const element = container.querySelector<HTMLElement>("[data-media-download-draggable='true']");
      expect(element).not.toBeNull();
      return element!;
    });
    expect(draggableHeader.getAttribute("draggable")).toBe("true");

    // Seek slider stays outside the draggable header.
    const slider = container.querySelector<HTMLElement>("[data-slot='slider']");
    expect(slider).not.toBeNull();
    expect(slider?.closest("[draggable='true']")).toBeNull();
    const sliderDragEvent = new Event("dragstart", { bubbles: true, cancelable: true });
    await act(async () => {
      slider?.dispatchEvent(sliderDragEvent);
    });
    expect(sliderDragEvent.defaultPrevented).toBe(false);
    expect(mockStartMediaDownloadDrag).not.toHaveBeenCalled();

    const mediaKey = mockGetMediaDownloadStatus.mock.calls.at(-1)?.[0] as string;
    const headerDragEvent = new Event("dragstart", { bubbles: true, cancelable: true });
    await act(async () => {
      draggableHeader.dispatchEvent(headerDragEvent);
    });
    expect(headerDragEvent.defaultPrevented).toBe(true);
    expect(mockStartMediaDownloadDrag).toHaveBeenCalledExactlyOnceWith({
      clientId: "client-1",
      mediaKey,
    });
  });

  it.each([
    {
      body: "voice-note.mp3",
      copySelector: "[data-audio-copy-file='true']",
      downloadSelector: "[data-audio-download-action='true']",
      mimeType: "audio/mpeg",
      url: "mxc://example/audio-copy-native",
    },
    {
      body: "chip.xm",
      copySelector: "[data-tracker-audio-copy-file='true']",
      downloadSelector: "[data-tracker-audio-download-action='true']",
      mimeType: "audio/x-xm",
      url: "mxc://example/audio-copy-tracker",
    },
  ])("exposes Copy file on downloaded $body and invalidates downloaded status on [missing]", async ({
    body,
    copySelector,
    downloadSelector,
    mimeType,
    url,
  }) => {
    const toastErrorSpy = vi.spyOn(toast, "error").mockImplementation(() => "");

    await act(async () => {
      root.render(
        createElement(AudioMessage, {
          clientId: "client-1",
          body,
          url: `${url}-not-downloaded`,
          mimeType,
          size: 4096,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();
    expect(container.querySelector(copySelector)).toBeNull();

    mockGetMediaDownloadStatus.mockResolvedValue({
      downloaded: true,
      downloadedAt: Date.now(),
      filename: body,
      localUrl: `tungstn-media-download://local/${body}`,
      size: 4096,
    });
    await act(async () => {
      root.render(
        createElement(AudioMessage, {
          clientId: "client-1",
          body,
          url,
          mimeType,
          size: 4096,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();

    const copyButton = await vi.waitFor(() => {
      const btn = container.querySelector<HTMLButtonElement>(copySelector);
      expect(btn).not.toBeNull();
      return btn!;
    });
    const mediaKey = mockGetMediaDownloadStatus.mock.calls.at(-1)?.[0] as string;

    await act(async () => {
      copyButton.click();
      await Promise.resolve();
    });
    expect(mockCopyMediaDownloadFile).toHaveBeenCalledExactlyOnceWith({
      clientId: "client-1",
      mediaKey,
    });
    await vi.waitFor(() => {
      expect(copyButton.getAttribute("aria-label")).toBe("Copied to clipboard");
    });

    mockCopyMediaDownloadFile.mockRejectedValueOnce(new Error("Error: [missing] Media download not found"));
    await act(async () => {
      copyButton.click();
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(toastErrorSpy).toHaveBeenCalledWith("File is no longer available on disk.");
      expect(container.querySelector(copySelector)).toBeNull();
      expect(container.querySelector<HTMLButtonElement>(downloadSelector)?.getAttribute("aria-label")).toBe("Download");
    });
  });

  it("handles <audio onError> on failed remote playback and recovers when downloaded locally", async () => {
    const url = "mxc://example/large-unencrypted-audio";
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    try {
      await act(async () => {
        root.render(
          createElement(AudioMessage, {
            clientId: "client-1",
            body: "podcast.mp3",
            url,
            mimeType: "audio/mpeg",
            size: 120 * 1024 * 1024,
            previewMedia: true,
          }),
        );
      });
      await flushPromises();

      const playButton = await vi.waitFor(() => {
        const btn = container.querySelector<HTMLButtonElement>("button");
        expect(btn).not.toBeNull();
        expect(btn?.disabled).toBe(false);
        return btn!;
      });

      await act(async () => {
        playButton.click();
        await Promise.resolve();
      });
      await flushPromises();

      const audio = container.querySelector<HTMLAudioElement>("audio[data-native-audio-preview='true']");
      expect(audio?.getAttribute("src")).toContain("tungstn-media-playback://");

      // Simulate HTTP 501 / media element load error firing onError on <audio>.
      await act(async () => {
        audio?.dispatchEvent(new Event("error"));
        await Promise.resolve();
      });
      expect(container.textContent).toContain("Audio failed to load.");

      // Downloading locally switches <audio> to tungstn-media-download:// and clears the error.
      const mediaKey = mockGetMediaDownloadStatus.mock.calls.at(-1)?.[0] as string;
      await act(async () => {
        emitMediaDownloadFinished({
          downloadId: "33333333-3333-4333-8333-333333333333",
          filename: "podcast.mp3",
          localUrl: "tungstn-media-download://local/podcast-mp3",
          mediaKey,
          size: 120 * 1024 * 1024,
          state: "completed",
        });
        await Promise.resolve();
      });
      await flushPromises();

      await vi.waitFor(() => {
        expect(audio?.getAttribute("src")).toBe("tungstn-media-download://local/podcast-mp3");
        expect(container.textContent).not.toContain("Audio failed to load.");
      });
    } finally {
      playSpy.mockRestore();
    }
  });

  it("does not create or leak an ObjectURL if unmounted while encrypted audio fetch is in flight", async () => {
    const sourceJson = JSON.stringify({ file: { url: "mxc://example/unmount-mid-fetch-audio" } });
    let resolveFetch!: (value: { data: string; mimeType: string }) => void;
    mockFetchMediaSource.mockReturnValueOnce(new Promise((resolve) => {
      resolveFetch = resolve;
    }));

    await act(async () => {
      root.render(
        createElement(AudioMessage, {
          clientId: "client-1",
          body: "secret-unmount.mp3",
          url: "",
          sourceJson,
          mimeType: "audio/mpeg",
          size: 2048,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();

    const playButton = await vi.waitFor(() => {
      const btn = container.querySelector<HTMLButtonElement>("button");
      expect(btn).not.toBeNull();
      expect(btn?.disabled).toBe(false);
      return btn!;
    });

    await act(async () => {
      playButton.click();
      await Promise.resolve();
    });

    expect(mockFetchMediaSource).toHaveBeenCalledExactlyOnceWith("client-1", sourceJson);
    expect(URL.createObjectURL).not.toHaveBeenCalled();

    await act(async () => {
      root.unmount();
    });

    await act(async () => {
      resolveFetch({
        data: window.btoa("late-decrypted-audio"),
        mimeType: "audio/mpeg",
      });
      await Promise.resolve();
    });
    await flushPromises();

    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it("calls audio.load() before audio.play() when retrying after <audio onError>", async () => {
    const calls: string[] = [];
    const loadSpy = vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {
      calls.push("load");
    });
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function play(this: HTMLMediaElement) {
      calls.push("play");
      this.dispatchEvent(new Event("play"));
      return Promise.resolve();
    });

    try {
      await act(async () => {
        root.render(
          createElement(AudioMessage, {
            clientId: "client-1",
            body: "retryable.mp3",
            url: "mxc://example/retryable-audio",
            mimeType: "audio/mpeg",
            size: 2048,
            previewMedia: true,
          }),
        );
      });
      await flushPromises();

      const playButton = await vi.waitFor(() => {
        const btn = container.querySelector<HTMLButtonElement>("button");
        expect(btn).not.toBeNull();
        expect(btn?.disabled).toBe(false);
        return btn!;
      });

      await act(async () => {
        playButton.click();
        await Promise.resolve();
      });
      await flushPromises();

      const audio = container.querySelector<HTMLAudioElement>("audio[data-native-audio-preview='true']");
      expect(audio?.getAttribute("src")).toContain("tungstn-media-playback://");
      expect(calls).toEqual(["play"]);

      await act(async () => {
        audio?.dispatchEvent(new Event("error"));
        await Promise.resolve();
      });
      expect(container.textContent).toContain("Audio failed to load.");

      calls.length = 0;
      await act(async () => {
        playButton.click();
        await Promise.resolve();
      });
      await flushPromises();

      expect(calls).toEqual(["load", "play"]);
      expect(container.textContent).not.toContain("Audio failed to load.");
      expect(playButton.textContent).toContain("Pause");
    } finally {
      loadSpy.mockRestore();
      playSpy.mockRestore();
    }
  });
});
