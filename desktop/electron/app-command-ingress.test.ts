import { describe, expect, it } from "vitest";
import {
  createCommandValidator,
  loadAppCommandManifest,
  normalizeAppCommandId,
  parseCommandArg,
} from "./app-command-ingress";

describe("app command ingress", () => {
  it("parses command-line command arguments", () => {
    expect(
      parseCommandArg(["electron", ".", "--command", "voice.toggleMute"]),
    ).toBe("voice.toggleMute");
    expect(
      parseCommandArg(["electron", ".", "--command=voice.toggleDeafen"]),
    ).toBe("voice.toggleDeafen");
    expect(parseCommandArg(["electron", ".", "--command"])).toBeNull();
    expect(
      parseCommandArg(["electron", ".", "--command", "--other"]),
    ).toBeNull();
  });

  it("validates commands against manifest entries", () => {
    const isKnown = createCommandValidator([
      { id: "voice.toggleMute", title: "Toggle mute", domain: "voice" },
    ]);

    expect(isKnown("voice.toggleMute")).toBe(true);
    expect(isKnown("voice.unknown")).toBe(false);
  });

  it("normalizes Hyprland global shortcut ids before dispatching to the app", () => {
    const entries = [
      { id: "voice.toggleMute", title: "Toggle mute", domain: "voice" },
    ];

    expect(normalizeAppCommandId("voice.toggleMute", entries)).toBe(
      "voice.toggleMute",
    );
    expect(normalizeAppCommandId("electron:voice.toggleMute", entries)).toBe(
      "voice.toggleMute",
    );
    expect(normalizeAppCommandId(":voice.toggleMute", entries)).toBe(
      "voice.toggleMute",
    );
    expect(
      normalizeAppCommandId("electron:electron:voice.toggleMute", entries),
    ).toBe("voice.toggleMute");
    expect(normalizeAppCommandId("electron:voice.unknown", entries)).toBeNull();
  });

  it("includes soundboard favorite slot and stopAll commands in the real manifest without default global bindings", () => {
    const entries = loadAppCommandManifest();
    const isKnown = createCommandValidator(entries);

    for (let slot = 1; slot <= 8; slot += 1) {
      const id = `soundboard.favorite.${slot}`;
      expect(isKnown(id)).toBe(true);
      expect(normalizeAppCommandId(`chat.tungstn:${id}`, entries)).toBe(id);
      const entry = entries.find((candidate) => candidate.id === id);
      expect(entry?.globalShortcut).toBeUndefined();
    }

    expect(isKnown("soundboard.stopAll")).toBe(true);
    expect(normalizeAppCommandId("chat.tungstn:soundboard.stopAll", entries)).toBe(
      "soundboard.stopAll",
    );
    expect(
      entries.find((candidate) => candidate.id === "soundboard.stopAll")
        ?.globalShortcut,
    ).toBeUndefined();
  });
});
