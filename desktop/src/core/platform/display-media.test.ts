// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getDisplayMediaCaptureConfig,
  listApplicationAudioStreams,
  listDisplayMediaSources,
  setDisplayMediaCaptureMode,
  setDisplayMediaSourceSelection,
} from "./display-media";

describe("display media platform service", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    Reflect.deleteProperty(window, "electronAPI");
  });

  it("uses browser-safe fallbacks outside Electron", async () => {
    await expect(listDisplayMediaSources()).resolves.toEqual([]);
    await expect(listApplicationAudioStreams()).resolves.toEqual([]);
    await expect(getDisplayMediaCaptureConfig()).resolves.toEqual({
      captureMode: "native",
      supportsNativeSystemPicker: false,
      useCustomSourcePicker: false,
      usesTrustedNativePickerWindow: false,
    });
    await expect(setDisplayMediaCaptureMode("custom")).resolves.toBeUndefined();
  });

  it("requires Electron for explicit source selection", async () => {
    await expect(setDisplayMediaSourceSelection({
      sourceId: "screen:1",
      includeAudio: true,
      appBundleId: null,
    })).rejects.toThrow("Display media source selection is unavailable");
  });

  it("forwards source selection to Electron", async () => {
    const setSelection = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(window, "electronAPI", {
      configurable: true,
      value: { setDisplayMediaSourceSelection: setSelection },
    });

    await setDisplayMediaSourceSelection({
      sourceId: "window:1",
      includeAudio: false,
      appBundleId: "com.example.App",
    });

    expect(setSelection).toHaveBeenCalledWith({
      sourceId: "window:1",
      includeAudio: false,
      appBundleId: "com.example.App",
    });
  });
});
