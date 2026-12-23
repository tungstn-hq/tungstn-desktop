// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { writeClipboardImage, writeClipboardText } from "./clipboard";

describe("clipboard platform service", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.replaceChildren();
    document.getSelection()?.removeAllRanges();
    Reflect.deleteProperty(window, "electronAPI");
    Reflect.deleteProperty(document, "execCommand");
  });

  it("prefers Electron clipboard writes", async () => {
    const writeClipboardTextMock = vi.fn().mockResolvedValue(undefined);
    const browserWrite = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(window, "electronAPI", {
      configurable: true,
      value: { writeClipboardText: writeClipboardTextMock },
    });
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: browserWrite },
    });

    await writeClipboardText("hello");

    expect(writeClipboardTextMock).toHaveBeenCalledWith("hello");
    expect(browserWrite).not.toHaveBeenCalled();
  });

  it("calls Electron clipboard writes on the exposed API object", async () => {
    const browserWrite = vi.fn().mockResolvedValue(undefined);
    const electronApi = {
      writeClipboardText: vi.fn(async function writeClipboardText(this: unknown, text: string) {
        expect(this).toBe(electronApi);
        expect(text).toBe("bound");
      }),
    };
    Object.defineProperty(window, "electronAPI", {
      configurable: true,
      value: electronApi,
    });
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: browserWrite },
    });

    await writeClipboardText("bound");

    expect(electronApi.writeClipboardText).toHaveBeenCalledWith("bound");
    expect(browserWrite).not.toHaveBeenCalled();
  });

  it("falls back to browser clipboard when Electron write fails", async () => {
    const browserWrite = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(window, "electronAPI", {
      configurable: true,
      value: {
        writeClipboardText: vi.fn().mockRejectedValue(new Error("native failed")),
      },
    });
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: browserWrite },
    });

    await writeClipboardText("fallback");

    expect(browserWrite).toHaveBeenCalledWith("fallback");
  });

  it("falls back to a textarea copy command when browser clipboard fails", async () => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: vi.fn().mockRejectedValue(new Error("browser failed")),
      },
    });
    const execCommand = vi.fn().mockReturnValue(true);
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      value: execCommand,
    });

    await writeClipboardText("textarea");

    expect(execCommand).toHaveBeenCalledWith("copy");
    expect(document.querySelector("textarea")).toBeNull();
  });
  it.each(["false", "missing", "throw", "selection"])("rejects %s failures, cleans up, and restores input focus/selection", async (failure) => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn().mockRejectedValue(new Error("sensitive copied contents")) },
    });
    const editor = document.createElement("input");
    editor.value = "composer text";
    document.body.appendChild(editor);
    editor.focus();
    editor.setSelectionRange(2, 7, "backward");
    const select = HTMLTextAreaElement.prototype.select;
    vi.spyOn(HTMLTextAreaElement.prototype, "select").mockImplementation(function (this: HTMLTextAreaElement) {
      this.focus();
      select.call(this);
      if (failure === "selection") throw new Error("sensitive copied contents");
    });
    if (failure !== "missing") Object.defineProperty(document, "execCommand", {
      configurable: true,
      value: vi.fn(() => {
        if (failure === "throw") throw new Error("sensitive copied contents");
        return false;
      }),
    });

    await expect(writeClipboardText("sensitive copied contents")).rejects.toThrow("Could not copy text to the clipboard.");
    expect(document.querySelector("textarea")).toBeNull();
    expect(document.activeElement).toBe(editor);
    expect([editor.selectionStart, editor.selectionEnd, editor.selectionDirection]).toEqual([2, 7, "backward"]);
  });

  it.each([true, false])("restores contenteditable focus and backward selection after copy returns %s", async (success) => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
    const editor = document.createElement("div");
    editor.contentEditable = "true";
    editor.tabIndex = 0;
    editor.textContent = "composer text";
    document.body.appendChild(editor);
    editor.focus();
    const selection = document.getSelection()!;
    selection.setBaseAndExtent(editor.firstChild!, 8, editor.firstChild!, 2);
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      value: vi.fn(() => {
        document.querySelector("textarea")!.focus();
        selection.selectAllChildren(document.querySelector("textarea")!);
        return success;
      }),
    });
    const result = writeClipboardText("copy");
    if (success) await result;
    else await expect(result).rejects.toThrow("Could not copy");
    expect(document.querySelector("textarea")).toBeNull();
    expect(document.activeElement).toBe(editor);
    expect(selection.anchorNode).toBe(editor.firstChild);
    expect(selection.anchorOffset).toBe(8);
    expect(selection.focusOffset).toBe(2);
  });

  it("does not restore a detached editor", async () => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
    const editor = document.createElement("input");
    document.body.appendChild(editor);
    editor.focus();
    const focus = vi.spyOn(editor, "focus");
    Object.defineProperty(document, "execCommand", { configurable: true, value: () => { editor.remove(); return true; } });
    await writeClipboardText("copy");
    expect(focus).not.toHaveBeenCalled();
    expect(document.querySelector("textarea")).toBeNull();
  });

  it("prefers Electron clipboard image writes on the exposed API object", async () => {
    const sample = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const browserWrite = vi.fn().mockResolvedValue(undefined);
    const electronApi = {
      writeClipboardImage: vi.fn(async function writeClipboardImage(this: unknown, bytes: Uint8Array) {
        expect(this).toBe(electronApi);
        expect(bytes).toBe(sample);
      }),
    };
    Object.defineProperty(window, "electronAPI", {
      configurable: true,
      value: electronApi,
    });
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { write: browserWrite },
    });

    await writeClipboardImage(sample, "image/png");

    expect(electronApi.writeClipboardImage).toHaveBeenCalledExactlyOnceWith(sample);
    expect(browserWrite).not.toHaveBeenCalled();
  });

  it("falls back to browser ClipboardItem for PNG image writes when Electron API is absent", async () => {
    const sample = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const browserWrite = vi.fn().mockResolvedValue(undefined);
    class FakeClipboardItem {
      constructor(public readonly items: Record<string, Blob>) {}
    }
    const originalClipboardItem = globalThis.ClipboardItem;
    Object.defineProperty(globalThis, "ClipboardItem", {
      configurable: true,
      value: FakeClipboardItem,
    });
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { write: browserWrite },
    });

    try {
      await writeClipboardImage(sample, "image/png");
      expect(browserWrite).toHaveBeenCalledOnce();
      const [items] = browserWrite.mock.calls[0] as [FakeClipboardItem[]];
      expect(items[0]?.items["image/png"]).toBeInstanceOf(Blob);
    } finally {
      Object.defineProperty(globalThis, "ClipboardItem", {
        configurable: true,
        value: originalClipboardItem,
      });
    }
  });

  it("rejects empty or failed clipboard image writes", async () => {
    await expect(writeClipboardImage(new Uint8Array(0), "image/png"))
      .rejects.toThrow("Could not copy image to the clipboard.");

    Object.defineProperty(window, "electronAPI", {
      configurable: true,
      value: {
        writeClipboardImage: vi.fn().mockRejectedValue(new Error("native failed")),
      },
    });
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });

    await expect(writeClipboardImage(new Uint8Array([1, 2, 3]), "image/png"))
      .rejects.toThrow("Could not copy image to the clipboard.");
  });

});
