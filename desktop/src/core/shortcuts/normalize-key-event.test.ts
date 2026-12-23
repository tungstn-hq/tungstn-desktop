import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeKeyEvent, normalizeMouseEvent } from "./normalize-key-event";

function keyEvent(init: Partial<KeyboardEvent>): KeyboardEvent {
  return {
    altKey: false,
    ctrlKey: false,
    isComposing: false,
    key: "",
    code: "",
    metaKey: false,
    shiftKey: false,
    ...init,
  } as KeyboardEvent;
}

function mouseEvent(init: Partial<MouseEvent>): MouseEvent {
  return {
    altKey: false,
    button: 0,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    ...init,
  } as MouseEvent;
}

describe("normalizeKeyEvent", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("uses Control as Mod on Linux and Windows style platforms", () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    expect(
      normalizeKeyEvent(keyEvent({ key: "m", ctrlKey: true, shiftKey: true })),
    ).toBe("Mod+Shift+M");
  });

  it("records Meta as Super on Linux and Windows style platforms", () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    expect(
      normalizeKeyEvent(keyEvent({ key: "m", metaKey: true, shiftKey: true })),
    ).toBe("Super+Shift+M");
  });

  it("uses Meta as Mod on macOS style platforms", () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    expect(
      normalizeKeyEvent(keyEvent({ key: "m", metaKey: true, shiftKey: true })),
    ).toBe("Mod+Shift+M");
  });

  it("preserves physical Control on macOS style platforms", () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    expect(
      normalizeKeyEvent(keyEvent({ key: "m", ctrlKey: true, shiftKey: true })),
    ).toBe("Control+Shift+M");
  });

  it("records physical keys instead of composed Option text", () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    expect(
      normalizeKeyEvent(
        keyEvent({
          altKey: true,
          code: "KeyM",
          key: "Â",
          metaKey: true,
          shiftKey: true,
        }),
      ),
    ).toBe("Mod+Alt+Shift+M");
  });

  it("normalizes a modifier used as the chord's primary key", () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    expect(
      normalizeKeyEvent(
        keyEvent({
          altKey: true,
          code: "AltLeft",
          key: "Alt",
          metaKey: true,
          shiftKey: true,
        }),
      ),
    ).toBe("Mod+Shift+Alt");
  });

  it("records mouse buttons with modifiers", () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    expect(normalizeMouseEvent(mouseEvent({ button: 3, altKey: true }))).toBe(
      "Alt+MouseBack",
    );
    expect(normalizeMouseEvent(mouseEvent({ button: 4, ctrlKey: true }))).toBe(
      "Mod+MouseForward",
    );
  });
});
