// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ClipboardImageError,
  isClipboardImageError,
  writeClipboardImage,
  writeClipboardText,
} from "./clipboard";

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

  it("prefers Electron clipboard image writes on the exposed API object and forwards animatedFrameOnly", async () => {
    const sample = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const browserWrite = vi.fn().mockResolvedValue(undefined);
    const electronApi = {
      writeClipboardImage: vi.fn(async function writeClipboardImage(this: unknown, bytes: Uint8Array) {
        expect(this).toBe(electronApi);
        expect(bytes).toBe(sample);
        return { animatedFrameOnly: true };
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

    await expect(writeClipboardImage(sample, "image/png")).resolves.toEqual({
      animatedFrameOnly: true,
    });

    expect(electronApi.writeClipboardImage).toHaveBeenCalledExactlyOnceWith(sample);
    expect(browserWrite).not.toHaveBeenCalled();

    electronApi.writeClipboardImage.mockResolvedValueOnce(undefined as unknown as { animatedFrameOnly: boolean });
    await expect(writeClipboardImage(sample, "image/png")).resolves.toEqual({
      animatedFrameOnly: false,
    });

    electronApi.writeClipboardImage.mockResolvedValueOnce({ animatedFrameOnly: false });
    await expect(writeClipboardImage(sample, "image/png")).resolves.toEqual({
      animatedFrameOnly: false,
    });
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
      await expect(writeClipboardImage(sample, "image/png")).resolves.toEqual({
        animatedFrameOnly: false,
      });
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

  it("rejects empty clipboard image writes without invoking Electron or browser clipboards", async () => {
    const electronWrite = vi.fn().mockResolvedValue(undefined);
    const browserWrite = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(window, "electronAPI", {
      configurable: true,
      value: { writeClipboardImage: electronWrite },
    });
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { write: browserWrite },
    });

    await expect(writeClipboardImage(new Uint8Array(0), "image/png"))
      .rejects.toThrow("Could not copy image to the clipboard.");
    expect(electronWrite).not.toHaveBeenCalled();
    expect(browserWrite).not.toHaveBeenCalled();
  });

  it.each(["image/png", "image/jpeg", "image/webp"] as const)(
    "never falls back to renderer decoding or navigator.clipboard when Electron writeClipboardImage rejects for %s",
    async (mimeType) => {
      const nativeError = new Error("native failed");
      const electronWrite = vi.fn().mockRejectedValue(nativeError);
      const browserWrite = vi.fn().mockResolvedValue(undefined);
      const createImageBitmapMock = vi.fn();
      class FakeClipboardItem {
        constructor(public readonly items: Record<string, Blob>) {}
      }
      const originalClipboardItem = globalThis.ClipboardItem;
      const originalCreateImageBitmap = globalThis.createImageBitmap;
      const createElementSpy = vi.spyOn(document, "createElement");

      Object.defineProperty(window, "electronAPI", {
        configurable: true,
        value: { writeClipboardImage: electronWrite },
      });
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { write: browserWrite },
      });
      Object.defineProperty(globalThis, "ClipboardItem", {
        configurable: true,
        value: FakeClipboardItem,
      });
      Object.defineProperty(globalThis, "createImageBitmap", {
        configurable: true,
        value: createImageBitmapMock,
      });

      try {
        await expect(writeClipboardImage(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), mimeType))
          .rejects.toBe(nativeError);
        expect(electronWrite).toHaveBeenCalledOnce();
        expect(createImageBitmapMock).not.toHaveBeenCalled();
        expect(browserWrite).not.toHaveBeenCalled();
        expect(createElementSpy).not.toHaveBeenCalledWith("canvas");
      } finally {
        Object.defineProperty(globalThis, "ClipboardItem", {
          configurable: true,
          value: originalClipboardItem,
        });
        Object.defineProperty(globalThis, "createImageBitmap", {
          configurable: true,
          value: originalCreateImageBitmap,
        });
      }
    },
  );

  it("normalizes tagged Electron IPC clipboard image errors into ClipboardImageError without browser fallback", async () => {
    const ipcError = new Error(
      "Error invoking remote method 'clipboard-write-image': RemoteImageError: [clipboard_png_too_large] Clipboard image exceeds byte limit when encoded as PNG",
    );
    const electronWrite = vi.fn().mockRejectedValue(ipcError);
    const browserWrite = vi.fn().mockResolvedValue(undefined);
    const createImageBitmapMock = vi.fn();
    const originalCreateImageBitmap = globalThis.createImageBitmap;

    Object.defineProperty(window, "electronAPI", {
      configurable: true,
      value: { writeClipboardImage: electronWrite },
    });
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { write: browserWrite },
    });
    Object.defineProperty(globalThis, "createImageBitmap", {
      configurable: true,
      value: createImageBitmapMock,
    });

    try {
      let caught: unknown;
      try {
        await writeClipboardImage(new Uint8Array([0xff, 0xd8, 0xff]), "image/jpeg");
      } catch (error) {
        caught = error;
      }
      expect(isClipboardImageError(caught)).toBe(true);
      expect(caught).toBeInstanceOf(ClipboardImageError);
      expect((caught as ClipboardImageError).code).toBe("clipboard_png_too_large");
      expect((caught as ClipboardImageError).message).toBe(
        "Clipboard image exceeds byte limit when encoded as PNG",
      );
      expect(createImageBitmapMock).not.toHaveBeenCalled();
      expect(browserWrite).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(globalThis, "createImageBitmap", {
        configurable: true,
        value: originalCreateImageBitmap,
      });
    }
  });

  it("normalizes preload byte-limit rejections into input_too_large without browser fallback", async () => {
    const electronWrite = vi.fn().mockRejectedValue(
      new Error("Clipboard image must be a non-empty bounded byte buffer"),
    );
    const browserWrite = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(window, "electronAPI", {
      configurable: true,
      value: { writeClipboardImage: electronWrite },
    });
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { write: browserWrite },
    });

    let caught: unknown;
    try {
      await writeClipboardImage(new Uint8Array([1, 2, 3]), "image/png");
    } catch (error) {
      caught = error;
    }
    expect(isClipboardImageError(caught)).toBe(true);
    expect((caught as ClipboardImageError).code).toBe("input_too_large");
    expect(browserWrite).not.toHaveBeenCalled();
  });

  it("converts non-PNG images via createImageBitmap and canvas only in browser mode", async () => {
    const sample = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
    const browserWrite = vi.fn().mockResolvedValue(undefined);
    const close = vi.fn();
    const drawImage = vi.fn();
    const encodedPng = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: "image/png" });
    const createImageBitmapMock = vi.fn().mockResolvedValue({ width: 16, height: 12, close });
    class FakeClipboardItem {
      constructor(public readonly items: Record<string, Blob>) {}
    }
    const originalClipboardItem = globalThis.ClipboardItem;
    const originalCreateImageBitmap = globalThis.createImageBitmap;
    const originalCreateElement = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation(((tagName: string) => {
      if (tagName === "canvas") {
        return {
          width: 0,
          height: 0,
          getContext: () => ({ drawImage }),
          toBlob: (callback: (blob: Blob | null) => void) => callback(encodedPng),
        } as unknown as HTMLCanvasElement;
      }
      return originalCreateElement(tagName);
    }) as typeof document.createElement);
    Object.defineProperty(globalThis, "ClipboardItem", {
      configurable: true,
      value: FakeClipboardItem,
    });
    Object.defineProperty(globalThis, "createImageBitmap", {
      configurable: true,
      value: createImageBitmapMock,
    });
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { write: browserWrite },
    });

    try {
      await expect(writeClipboardImage(sample, "image/jpeg")).resolves.toEqual({
        animatedFrameOnly: false,
      });
      expect(createImageBitmapMock).toHaveBeenCalledOnce();
      expect(drawImage).toHaveBeenCalledOnce();
      expect(close).toHaveBeenCalledOnce();
      expect(browserWrite).toHaveBeenCalledOnce();
      const [items] = browserWrite.mock.calls[0] as [FakeClipboardItem[]];
      expect(items[0]?.items["image/png"]).toBe(encodedPng);
    } finally {
      Object.defineProperty(globalThis, "ClipboardItem", {
        configurable: true,
        value: originalClipboardItem,
      });
      Object.defineProperty(globalThis, "createImageBitmap", {
        configurable: true,
        value: originalCreateImageBitmap,
      });
    }
  });

});
