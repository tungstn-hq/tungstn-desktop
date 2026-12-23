// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { installFocusedBrowserShortcutRecorder } from "./shortcut-recorder";

function keyEvent(
  type: "keydown" | "keyup",
  init: KeyboardEventInit,
): KeyboardEvent {
  return new KeyboardEvent(type, {
    bubbles: true,
    cancelable: true,
    ...init,
  });
}

function mouseEvent(type: "mousedown" | "mouseup", init: MouseEventInit) {
  return new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    ...init,
  });
}

describe("installFocusedBrowserShortcutRecorder", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("commits macOS Command chords on keydown without waiting for keyup", () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    const onCommit = vi.fn();
    const removeRecorder = installFocusedBrowserShortcutRecorder(onCommit);

    window.dispatchEvent(
      keyEvent("keydown", {
        code: "MetaLeft",
        key: "Meta",
        metaKey: true,
      }),
    );
    expect(onCommit).not.toHaveBeenCalled();

    window.dispatchEvent(
      keyEvent("keydown", {
        code: "ShiftLeft",
        key: "Shift",
        metaKey: true,
        shiftKey: true,
      }),
    );
    expect(onCommit).not.toHaveBeenCalled();

    window.dispatchEvent(
      keyEvent("keydown", {
        code: "KeyM",
        key: "m",
        metaKey: true,
        shiftKey: true,
      }),
    );

    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith("Mod+Shift+M");
    removeRecorder();
  });

  it.each([
    {
      platform: "MacIntel",
      event: { code: "MetaLeft", key: "Meta", metaKey: true },
      shortcut: "Mod",
    },
    {
      platform: "MacIntel",
      event: { code: "ControlLeft", key: "Control", ctrlKey: true },
      shortcut: "Control",
    },
    {
      platform: "Win32",
      event: { code: "ControlLeft", key: "Control", ctrlKey: true },
      shortcut: "Mod",
    },
    {
      platform: "Linux x86_64",
      event: { code: "MetaLeft", key: "Meta", metaKey: true },
      shortcut: "Super",
    },
    {
      platform: "Linux x86_64",
      event: { altKey: true, code: "AltLeft", key: "Alt" },
      shortcut: "Alt",
    },
    {
      platform: "Linux x86_64",
      event: { code: "ShiftLeft", key: "Shift", shiftKey: true },
      shortcut: "Shift",
    },
  ])(
    "commits $shortcut only when the modifier is released on $platform",
    ({ platform, event, shortcut }) => {
      vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
      const onCommit = vi.fn();
      const removeRecorder = installFocusedBrowserShortcutRecorder(onCommit);

      window.dispatchEvent(keyEvent("keydown", event));
      expect(onCommit).not.toHaveBeenCalled();

      window.dispatchEvent(
        keyEvent("keyup", {
          ...event,
          altKey: false,
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
        }),
      );

      expect(onCommit).toHaveBeenCalledTimes(1);
      expect(onCommit).toHaveBeenCalledWith(shortcut);
      removeRecorder();
    },
  );

  it("does not treat a multi-modifier sequence as a single modifier", () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
    const onCommit = vi.fn();
    const removeRecorder = installFocusedBrowserShortcutRecorder(onCommit);

    window.dispatchEvent(
      keyEvent("keydown", {
        code: "ControlLeft",
        key: "Control",
        ctrlKey: true,
      }),
    );
    window.dispatchEvent(
      keyEvent("keydown", {
        code: "ShiftLeft",
        key: "Shift",
        ctrlKey: true,
        shiftKey: true,
      }),
    );
    window.dispatchEvent(
      keyEvent("keyup", {
        code: "ShiftLeft",
        key: "Shift",
        ctrlKey: true,
      }),
    );
    window.dispatchEvent(
      keyEvent("keyup", {
        code: "ControlLeft",
        key: "Control",
      }),
    );

    expect(onCommit).not.toHaveBeenCalled();
    removeRecorder();
  });

  it("commits only once while the recorder is still installed", () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    const onCommit = vi.fn();
    const removeRecorder = installFocusedBrowserShortcutRecorder(onCommit);

    window.dispatchEvent(
      keyEvent("keydown", {
        code: "KeyM",
        key: "m",
        metaKey: true,
      }),
    );
    window.dispatchEvent(
      keyEvent("keydown", {
        code: "KeyM",
        key: "m",
        metaKey: true,
        repeat: true,
      }),
    );

    expect(onCommit).toHaveBeenCalledTimes(1);
    removeRecorder();
  });

  it("commits mouse shortcuts on mousedown", () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const onCommit = vi.fn();
    const removeRecorder = installFocusedBrowserShortcutRecorder(onCommit);

    window.dispatchEvent(
      mouseEvent("mousedown", {
        altKey: true,
        button: 3,
      }),
    );

    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith("Alt+MouseBack");
    removeRecorder();
  });

  it("does not record the primary mouse button", () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const onCommit = vi.fn();
    const removeRecorder = installFocusedBrowserShortcutRecorder(onCommit);

    window.dispatchEvent(
      mouseEvent("mousedown", {
        button: 0,
      }),
    );

    expect(onCommit).not.toHaveBeenCalled();
    removeRecorder();
  });
});
