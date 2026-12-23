import { describe, expect, it } from "vitest";
import {
  normalizeVoiceVideoAdaptationPreference,
  toRtcDegradationPreference,
} from "./video-adaptation";

describe("voice video adaptation", () => {
  it("normalizes persisted values and falls back to automatic", () => {
    expect(
      normalizeVoiceVideoAdaptationPreference(
        "maintain-framerate-and-resolution",
      ),
    ).toBe("maintain-framerate-and-resolution");
    expect(normalizeVoiceVideoAdaptationPreference("unsupported")).toBe("auto");
  });

  it("leaves automatic policy ownership to LiveKit", () => {
    expect(toRtcDegradationPreference("auto")).toBeUndefined();
    expect(
      toRtcDegradationPreference("maintain-framerate-and-resolution"),
    ).toBe("maintain-framerate-and-resolution");
  });
});
