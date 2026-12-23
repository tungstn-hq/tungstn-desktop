import { describe, expect, it } from "vitest";
import {
  getSoundOptionsForKind,
  makeCustomSoundValue,
  normalizeNotificationSoundValue,
  resolveSoundSource,
  soundLabelForValue,
} from "./notification-sounds";

describe("notification sound presets", () => {
  it("preserves the enrolled filename and uses presets for legacy path preferences", async () => {
    const value = makeCustomSoundValue("041ef3e8-ca88-4696-a20c-af4031aa8adb.wav", "Bell & chime.wav");
    expect(soundLabelForValue(value)).toBe("Bell & chime.wav");
    expect(normalizeNotificationSoundValue(value, "mention")).toBe(value);
    expect(normalizeNotificationSoundValue("custom:/fixtures/bell.wav", "mention")).toBe("notify:M_2");
    await expect(resolveSoundSource("custom:/fixtures/bell.wav")).resolves.toBeNull();
  });

  it("discovers bundled message and call sound assets", async () => {
    const messageOptions = getSoundOptionsForKind("message");
    const callOptions = getSoundOptionsForKind("call-incoming");

    expect(messageOptions.map((option) => option.value)).toContain("notify:M_1");
    expect(messageOptions.length).toBeGreaterThanOrEqual(7);
    expect(callOptions.map((option) => option.value)).toContain("ring:A");
    expect(callOptions.length).toBeGreaterThanOrEqual(16);
    expect(soundLabelForValue("notify:M_1")).toBe("M 1");
    await expect(resolveSoundSource("ring:A")).resolves.toMatch(/A\.ogg/);
  });

  it("supports call-outgoing with ring:B default, ring:* presets, and custom:* selections", async () => {
    const outgoingOptions = getSoundOptionsForKind("call-outgoing");
    expect(outgoingOptions.map((option) => option.value)).toContain("ring:B");
    expect(outgoingOptions.length).toBeGreaterThanOrEqual(16);

    expect(normalizeNotificationSoundValue("", "call-outgoing")).toBe("ring:B");
    expect(normalizeNotificationSoundValue("notify:M_1", "call-outgoing")).toBe("ring:B");
    expect(normalizeNotificationSoundValue("ring:C", "call-outgoing")).toBe("ring:C");
    expect(normalizeNotificationSoundValue("unknown-preset", "call-outgoing")).toBe("ring:B");

    const custom = makeCustomSoundValue("041ef3e8-ca88-4696-a20c-af4031aa8adb.ogg", "Dial.ogg");
    expect(normalizeNotificationSoundValue(custom, "call-outgoing")).toBe(custom);
    expect(normalizeNotificationSoundValue("custom:invalid", "call-outgoing")).toBe("ring:B");
    await expect(resolveSoundSource("ring:B")).resolves.toMatch(/B\.ogg/);
  });
});
