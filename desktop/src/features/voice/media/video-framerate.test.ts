import { describe, expect, it } from "vitest";
import {
  VOICE_FRAMERATE_PRESETS,
  isVoiceFrameratePreference,
  normalizeVoiceFrameratePreference,
  resolveVoiceFramerate,
} from "./video-framerate";

describe("voice video framerate", () => {
  it("offers only supported output rates", () => {
    expect(VOICE_FRAMERATE_PRESETS).toEqual([15, 24, 30, 60]);
  });

  it("accepts both numeric and source preferences", () => {
    expect(isVoiceFrameratePreference(60)).toBe(true);
    expect(isVoiceFrameratePreference("source")).toBe(true);
    expect(isVoiceFrameratePreference("60")).toBe(false);
    expect(isVoiceFrameratePreference(Number.NaN)).toBe(false);
  });

  it("normalizes stored numeric and source preferences", () => {
    expect(normalizeVoiceFrameratePreference("source")).toBe("source");
    expect(normalizeVoiceFrameratePreference(144)).toBe(60);
    expect(normalizeVoiceFrameratePreference(500)).toBe(60);
    expect(normalizeVoiceFrameratePreference(0)).toBe(1);
    expect(normalizeVoiceFrameratePreference("144")).toBe(30);
  });

  it("caps source and legacy numeric rates at the supported output maximum", () => {
    expect(resolveVoiceFramerate("source", 119.88)).toBe(60);
    expect(resolveVoiceFramerate("source", null)).toBe(60);
    expect(resolveVoiceFramerate("source", 0)).toBe(60);
    expect(resolveVoiceFramerate(165, 60)).toBe(60);
  });
});
