import { pathToFileURL } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  class MockElectronClipboardItem {
    readonly items: Record<string, Blob | string>;
    constructor(items: Record<string, Blob | string>) {
      this.items = items;
    }
  }
  return {
    ClipboardItem: MockElectronClipboardItem,
    clipboardWrite: vi.fn(),
  };
});

vi.mock("electron", () => ({
  ClipboardItem: mocks.ClipboardItem,
  clipboard: { write: mocks.clipboardWrite },
}));

import {
  buildClipboardFileEntries,
  writeClipboardFileReference,
} from "./clipboard-file";

const FORMAT_URI_LIST = 'electron application/osclipboard;format="text/uri-list"';
const FORMAT_GNOME = 'electron application/osclipboard;format="x-special/gnome-copied-files"';
const FORMAT_MACOS = 'electron application/osclipboard;format="public.file-url"';
const FORMAT_WIN32 = 'electron application/osclipboard;format="FileNameW"';

describe("clipboard-file", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.clipboardWrite.mockResolvedValue(undefined);
  });

  it("builds linux text/uri-list and gnome-copied-files entries with percent-encoding and no text/plain", async () => {
    const filePath = "/home/alice/my docs/note #1?a=b%20\r\n日本語.pdf";
    const expectedUri = pathToFileURL(filePath, { windows: false }).toString();
    expect(expectedUri).toBe(
      "file:///home/alice/my%20docs/note%20%231%3Fa=b%2520%0D%0A%E6%97%A5%E6%9C%AC%E8%AA%9E.pdf",
    );

    const entries = buildClipboardFileEntries(filePath, "linux");
    expect(Object.keys(entries).sort()).toEqual([FORMAT_URI_LIST, FORMAT_GNOME].sort());
    expect(entries["text/plain"]).toBeUndefined();
    expect(entries['electron application/osclipboard;format="text/plain"']).toBeUndefined();

    const uriListBlob = entries[FORMAT_URI_LIST];
    const gnomeBlob = entries[FORMAT_GNOME];
    expect(uriListBlob).toBeInstanceOf(Blob);
    expect(gnomeBlob).toBeInstanceOf(Blob);
    expect(uriListBlob.type).toBe("text/uri-list");
    expect(gnomeBlob.type).toBe("text/plain");

    const uriListText = await uriListBlob.text();
    const gnomeText = await gnomeBlob.text();
    expect(uriListText).toBe(`${expectedUri}\r\n`);
    expect(uriListText.endsWith("\r\n")).toBe(true);
    expect(gnomeText).toBe(`copy\n${expectedUri}`);
    expect(gnomeText.startsWith("copy\n")).toBe(true);
  });

  it("builds darwin public.file-url entry with file:// URI and no text/plain", async () => {
    const filePath = "/Users/alice/Downloads/holiday photo #2.png";
    const expectedUri = pathToFileURL(filePath, { windows: false }).toString();
    expect(expectedUri).toBe("file:///Users/alice/Downloads/holiday%20photo%20%232.png");

    const entries = buildClipboardFileEntries(filePath, "darwin");
    expect(Object.keys(entries)).toEqual([FORMAT_MACOS]);
    expect(entries["text/plain"]).toBeUndefined();

    const blob = entries[FORMAT_MACOS];
    expect(blob).toBeInstanceOf(Blob);
    expect(blob.type).toBe("text/plain");
    expect(await blob.text()).toBe(expectedUri);
  });

  it("builds win32 FileNameW entry encoded as double-NUL-terminated UTF-16LE with exact byte length", async () => {
    const paths = [
      "C:\\Users\\alice\\Downloads\\my report (final) 日本語.pdf",
      "\\\\fileserver\\share\\archive.zip",
    ];

    for (const filePath of paths) {
      const entries = buildClipboardFileEntries(filePath, "win32");
      expect(Object.keys(entries)).toEqual([FORMAT_WIN32]);
      expect(entries["text/plain"]).toBeUndefined();

      const blob = entries[FORMAT_WIN32];
      expect(blob).toBeInstanceOf(Blob);
      const rawBytes = new Uint8Array(await blob.arrayBuffer());
      expect(rawBytes.byteLength).toBe((filePath.length + 2) * 2);
      expect(Array.from(rawBytes.slice(-4))).toEqual([0, 0, 0, 0]);
      expect(Buffer.from(rawBytes).toString("utf16le")).toBe(`${filePath}\0\0`);
    }
  });

  it("rejects empty, NUL-containing, relative paths, and unsupported platforms without leaking paths", () => {
    const invalidPaths = [
      "",
      "/tmp/secret\0file.txt",
      "relative/secret.txt",
      "./secret.txt",
      "../secret.txt",
      "C:\\Users\\alice\\secret.txt",
    ];

    for (const badPath of invalidPaths) {
      let linuxErr: unknown;
      try {
        buildClipboardFileEntries(badPath, "linux");
      } catch (error) {
        linuxErr = error;
      }
      expect(linuxErr).toBeInstanceOf(Error);
      if (badPath.length > 0) {
        expect((linuxErr as Error).message).not.toContain(badPath);
      }

      let darwinErr: unknown;
      try {
        buildClipboardFileEntries(badPath, "darwin");
      } catch (error) {
        darwinErr = error;
      }
      expect(darwinErr).toBeInstanceOf(Error);
      if (badPath.length > 0) {
        expect((darwinErr as Error).message).not.toContain(badPath);
      }
    }

    for (const badWinPath of [
      "",
      "C:\\Users\\alice\\bad\0file.txt",
      "relative\\secret.txt",
      "C:relative.txt",
      "../secret.txt",
    ]) {
      let winErr: unknown;
      try {
        buildClipboardFileEntries(badWinPath, "win32");
      } catch (error) {
        winErr = error;
      }
      expect(winErr).toBeInstanceOf(Error);
      if (badWinPath.length > 0) {
        expect((winErr as Error).message).not.toContain(badWinPath);
      }
    }

    for (const unsupportedPlatform of ["freebsd", "sunos", "aix"] as const) {
      expect(() =>
        buildClipboardFileEntries("/tmp/secret.bin", unsupportedPlatform),
      ).toThrow("[unsupported_platform]");
    }
  });

  it("writes a 1-element ClipboardItem array to electron.clipboard.write for each supported platform", async () => {
    await writeClipboardFileReference("/tmp/example file.txt", "linux");
    await writeClipboardFileReference("/Users/alice/example file.txt", "darwin");
    await writeClipboardFileReference("C:\\Users\\alice\\example file.txt", "win32");

    expect(mocks.clipboardWrite).toHaveBeenCalledTimes(3);

    const linuxItems = mocks.clipboardWrite.mock.calls[0]?.[0] as InstanceType<
      typeof mocks.ClipboardItem
    >[];
    expect(linuxItems).toHaveLength(1);
    expect(linuxItems[0]).toBeInstanceOf(mocks.ClipboardItem);
    expect(Object.keys(linuxItems[0].items).sort()).toEqual(
      [FORMAT_URI_LIST, FORMAT_GNOME].sort(),
    );
    expect(await (linuxItems[0].items[FORMAT_URI_LIST] as Blob).text()).toBe(
      "file:///tmp/example%20file.txt\r\n",
    );
    expect(await (linuxItems[0].items[FORMAT_GNOME] as Blob).text()).toBe(
      "copy\nfile:///tmp/example%20file.txt",
    );

    const darwinItems = mocks.clipboardWrite.mock.calls[1]?.[0] as InstanceType<
      typeof mocks.ClipboardItem
    >[];
    expect(darwinItems).toHaveLength(1);
    expect(Object.keys(darwinItems[0].items)).toEqual([FORMAT_MACOS]);
    expect(await (darwinItems[0].items[FORMAT_MACOS] as Blob).text()).toBe(
      "file:///Users/alice/example%20file.txt",
    );

    const win32Items = mocks.clipboardWrite.mock.calls[2]?.[0] as InstanceType<
      typeof mocks.ClipboardItem
    >[];
    expect(win32Items).toHaveLength(1);
    expect(Object.keys(win32Items[0].items)).toEqual([FORMAT_WIN32]);
    expect(
      Buffer.from(await (win32Items[0].items[FORMAT_WIN32] as Blob).arrayBuffer()).toString(
        "utf16le",
      ),
    ).toBe("C:\\Users\\alice\\example file.txt\0\0");

    mocks.clipboardWrite.mockClear();
    await expect(
      writeClipboardFileReference("relative/file.txt", "linux"),
    ).rejects.toThrow("Clipboard file path must be absolute");
    await expect(
      writeClipboardFileReference("/tmp/file.txt", "freebsd"),
    ).rejects.toThrow("[unsupported_platform]");
    expect(mocks.clipboardWrite).not.toHaveBeenCalled();
  });
});
