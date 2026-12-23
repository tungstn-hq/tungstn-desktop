import { describe, expect, it } from "vitest";
import {
  DEFAULT_DISPLAY_MEDIA_CAPTURE_MODE,
  getDisplayMediaPickerConfig,
  shouldGrantDisplayMediaAudio,
  shouldUseSystemDisplayMediaPicker,
  supportsSourceAwareDisplayMediaPicker,
} from "./display-media-audio-policy";

describe("display media audio policy", () => {
  it("does not grant audio without an explicit custom-picker selection on macOS", () => {
    expect(
      shouldGrantDisplayMediaAudio({
        audioRequested: true,
        selectionIncludesAudio: false,
      }),
    ).toBe(false);
  });

  it("does not grant audio to a video-only share", () => {
    expect(
      shouldGrantDisplayMediaAudio({
        audioRequested: false,
        selectionIncludesAudio: true,
      }),
    ).toBe(false);
  });

  it("requires explicit audio selection in the custom macOS picker", () => {
    const policy = {
      audioRequested: true,
    };

    expect(
      shouldGrantDisplayMediaAudio({
        ...policy,
        selectionIncludesAudio: true,
      }),
    ).toBe(true);
    expect(
      shouldGrantDisplayMediaAudio({
        ...policy,
        selectionIncludesAudio: false,
      }),
    ).toBe(false);
  });

  it("requires explicit audio on other platforms", () => {
    expect(
      shouldGrantDisplayMediaAudio({
        audioRequested: true,
        selectionIncludesAudio: false,
      }),
    ).toBe(false);
  });

  it("uses the system picker only when native capture is selected", () => {
    expect(shouldUseSystemDisplayMediaPicker("native", true)).toBe(true);
    expect(shouldUseSystemDisplayMediaPicker("custom", true)).toBe(false);
  });

  it("preserves the system picker where the source-aware picker is unsupported", () => {
    expect(shouldUseSystemDisplayMediaPicker("native", false)).toBe(true);
    expect(shouldUseSystemDisplayMediaPicker("custom", false)).toBe(true);
  });

  it("supports the source-aware picker on Windows and macOS", () => {
    expect(supportsSourceAwareDisplayMediaPicker("win32")).toBe(true);
    expect(supportsSourceAwareDisplayMediaPicker("darwin")).toBe(true);
    expect(supportsSourceAwareDisplayMediaPicker("linux")).toBe(true);
  });

  it("defaults Windows to the custom picker while preserving a native fallback", () => {
    expect(DEFAULT_DISPLAY_MEDIA_CAPTURE_MODE).toBe("custom");
    expect(getDisplayMediaPickerConfig("custom", "win32")).toEqual({
      supportsNativeSystemPicker: true,
      useCustomSourcePicker: true,
    });
    expect(getDisplayMediaPickerConfig("native", "win32")).toEqual({
      supportsNativeSystemPicker: true,
      useCustomSourcePicker: false,
    });
    expect(getDisplayMediaPickerConfig("custom", "linux")).toEqual({
      supportsNativeSystemPicker: false,
      useCustomSourcePicker: true,
    });
  });
});
