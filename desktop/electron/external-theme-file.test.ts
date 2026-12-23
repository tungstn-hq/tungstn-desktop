import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createStarterExternalThemeFile,
  ExternalThemeFileWatcher,
  MAX_EXTERNAL_THEME_FILE_BYTES,
  parseExternalThemeJson,
  readExternalThemeFile,
  resolveExternalThemeFilePath,
} from "./external-theme-file";
import type { ExternalThemeFileState } from "./preload-api";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tungstn-ext-theme-"));
  tempDirs.push(dir);
  return dir;
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 2000,
  intervalMs = 20,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  expect(predicate()).toBe(true);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("resolveExternalThemeFilePath", () => {
  it("resolves XDG path on Linux using XDG_CONFIG_HOME when absolute, else ~/.config", () => {
    expect(
      resolveExternalThemeFilePath({
        platform: "linux",
        userDataDir: "/home/alice/.config/Tungstn",
        env: { XDG_CONFIG_HOME: "/custom/config" },
        homedir: "/home/alice",
      }),
    ).toBe(path.join("/custom/config", "tungstn", "theme.json"));

    expect(
      resolveExternalThemeFilePath({
        platform: "linux",
        userDataDir: "/home/alice/.config/Tungstn",
        env: {},
        homedir: "/home/alice",
      }),
    ).toBe(path.join("/home/alice", ".config", "tungstn", "theme.json"));

    expect(
      resolveExternalThemeFilePath({
        platform: "linux",
        userDataDir: "/home/alice/.config/Tungstn",
        env: { XDG_CONFIG_HOME: "relative/path" },
        homedir: "/home/alice",
      }),
    ).toBe(path.join("/home/alice", ".config", "tungstn", "theme.json"));
  });

  it("resolves under userDataDir on macOS and Windows", () => {
    expect(
      resolveExternalThemeFilePath({
        platform: "darwin",
        userDataDir: "/Users/alice/Library/Application Support/Tungstn",
      }),
    ).toBe(path.join("/Users/alice/Library/Application Support/Tungstn", "theme.json"));

    expect(
      resolveExternalThemeFilePath({
        platform: "win32",
        userDataDir: "C:\\Users\\Alice\\AppData\\Roaming\\Tungstn",
      }),
    ).toBe(path.join("C:\\Users\\Alice\\AppData\\Roaming\\Tungstn", "theme.json"));
  });
});

describe("parseExternalThemeJson and readExternalThemeFile", () => {
  it("parses valid single-mode files, normalizes hex, sanitizes name, and ignores unknown keys", () => {
    const raw = JSON.stringify({
      version: 1,
      name: `  Noctalia\u0000\u0007\n ${"x".repeat(80)}`,
      polarity: "dark",
      unknownTopLevel: true,
      colors: {
        primary: "#89B4FA",
        background: "#11111B",
        card: "#1E1E2E",
        sidebar: "#181825",
        border: "#313244",
        destructive: "#F38BA8",
        success: "#A6E3A1",
        warning: "#F9E2AF",
        futureColorKey: "#123456",
      },
    });

    const parsed = parseExternalThemeJson(raw, "/tmp/theme.json");
    expect(parsed.status).toBe("valid");
    if (parsed.status !== "valid") return;
    expect(parsed.theme.version).toBe(1);
    expect(parsed.theme.polarity).toBe("dark");
    expect(parsed.theme.name?.length).toBe(64);
    expect(parsed.theme.name?.startsWith("Noctalia ")).toBe(true);
    expect(parsed.theme.colors).toEqual({
      primary: "#89b4fa",
      background: "#11111b",
      card: "#1e1e2e",
      sidebar: "#181825",
      border: "#313244",
      destructive: "#f38ba8",
      success: "#a6e3a1",
      warning: "#f9e2af",
    });
  });

  it("parses valid dual-mode files with dark and light palettes", () => {
    const raw = JSON.stringify({
      version: 1,
      name: "Catppuccin",
      dark: { primary: "#89b4fa", background: "#1e1e2e" },
      light: { primary: "#1e66f5", background: "#eff1f5" },
    });

    const parsed = parseExternalThemeJson(raw, "/tmp/theme.json");
    expect(parsed).toEqual({
      status: "valid",
      filePath: "/tmp/theme.json",
      theme: {
        version: 1,
        name: "Catppuccin",
        dark: { primary: "#89b4fa", background: "#1e1e2e" },
        light: { primary: "#1e66f5", background: "#eff1f5" },
      },
    });
  });

  it("rejects invalid JSON, unsupported versions, bad polarity, empty colors, and malformed hex values", () => {
    expect(parseExternalThemeJson("{not json", "/tmp/theme.json")).toMatchObject({
      status: "invalid",
    });

    expect(parseExternalThemeJson(JSON.stringify({ version: 2, colors: { primary: "#112233" } }), "/tmp/theme.json"))
      .toEqual({
        status: "invalid",
        filePath: "/tmp/theme.json",
        error: "Unsupported theme.json version; expected 1.",
      });

    expect(parseExternalThemeJson(JSON.stringify({ version: 1, polarity: "auto", colors: { primary: "#112233" } }), "/tmp/theme.json"))
      .toMatchObject({
        status: "invalid",
        error: expect.stringContaining("polarity"),
      });

    expect(parseExternalThemeJson(JSON.stringify({ version: 1, colors: { primary: "{{colors.primary.default.hex}}" } }), "/tmp/theme.json"))
      .toMatchObject({
        status: "invalid",
        error: expect.stringContaining("colors.primary"),
      });

    expect(parseExternalThemeJson(JSON.stringify({ version: 1, dark: { border: "#11223344" } }), "/tmp/theme.json"))
      .toMatchObject({
        status: "invalid",
        error: expect.stringContaining("dark.border"),
      });

    expect(parseExternalThemeJson(JSON.stringify({ version: 1, colors: { unknownOnly: "#112233" } }), "/tmp/theme.json"))
      .toEqual({
        status: "invalid",
        filePath: "/tmp/theme.json",
        error: "theme.json must define at least one valid color.",
      });
  });

  it("reads regular and symlinked files, reports missing files, and rejects directories and >16 KiB files", async () => {
    const dir = createTempDir();
    const missingPath = path.join(dir, "missing", "theme.json");
    expect(await readExternalThemeFile(missingPath)).toEqual({
      status: "missing",
      filePath: missingPath,
    });

    const dirAsTheme = path.join(dir, "dir-theme.json");
    fs.mkdirSync(dirAsTheme);
    expect(await readExternalThemeFile(dirAsTheme)).toEqual({
      status: "invalid",
      filePath: dirAsTheme,
      error: "External theme path must be a regular file.",
    });

    const oversizedPath = path.join(dir, "huge.json");
    const padding = " ".repeat(MAX_EXTERNAL_THEME_FILE_BYTES + 64);
    fs.writeFileSync(oversizedPath, `{"version":1,"colors":{"primary":"#112233"}${padding}}`, "utf8");
    expect(await readExternalThemeFile(oversizedPath)).toEqual({
      status: "invalid",
      filePath: oversizedPath,
      error: "External theme file exceeds the 16 KiB limit.",
    });

    const realTarget = path.join(dir, "real-theme.json");
    fs.writeFileSync(
      realTarget,
      JSON.stringify({ version: 1, name: "Stow Theme", colors: { primary: "#89b4fa" } }),
      "utf8",
    );
    const symlinkPath = path.join(dir, "theme.json");
    fs.symlinkSync(realTarget, symlinkPath);
    expect(await readExternalThemeFile(symlinkPath)).toEqual({
      status: "valid",
      filePath: symlinkPath,
      theme: {
        version: 1,
        name: "Stow Theme",
        colors: { primary: "#89b4fa" },
      },
    });
  });
});

describe("createStarterExternalThemeFile", () => {
  it("creates parent dir and writes a valid v1 starter file without ever overwriting existing files", async () => {
    const dir = createTempDir();
    const themePath = path.join(dir, "nested", "tungstn", "theme.json");

    const first = await createStarterExternalThemeFile(
      themePath,
      {
        polarity: "dark",
        colors: {
          primary: "#7AA2F7",
          background: "#1A1B26",
          card: "#24283B",
          sidebar: "#16161E",
          border: "#414868",
        },
      },
      "dark",
    );
    expect(first).toEqual({ created: true, filePath: themePath });

    const parsed = await readExternalThemeFile(themePath);
    expect(parsed).toEqual({
      status: "valid",
      filePath: themePath,
      theme: {
        version: 1,
        name: "Custom",
        polarity: "dark",
        colors: {
          primary: "#7aa2f7",
          background: "#1a1b26",
          card: "#24283b",
          sidebar: "#16161e",
          border: "#414868",
        },
      },
    });

    // Exclusive create (wx) must never clobber an existing user file.
    const originalContent = fs.readFileSync(themePath, "utf8");
    const second = await createStarterExternalThemeFile(
      themePath,
      { polarity: "light", colors: { primary: "#ff0000" } },
      "light",
    );
    expect(second).toEqual({ created: false, filePath: themePath });
    expect(fs.readFileSync(themePath, "utf8")).toBe(originalContent);
  });
});

describe("ExternalThemeFileWatcher", () => {
  it("does not create missing parent dirs on startup and attaches after directory creation + reload", async () => {
    const dir = createTempDir();
    const missingDir = path.join(dir, "does-not-exist");
    const themePath = path.join(missingDir, "theme.json");
    const onChange = vi.fn();

    const watcher = new ExternalThemeFileWatcher({
      filePath: themePath,
      debounceMs: 25,
      onChange,
    });

    try {
      const initial = await watcher.start();
      expect(initial).toEqual({ status: "missing", filePath: themePath });
      expect(fs.existsSync(missingDir)).toBe(false);
      expect(watcher.isWatching()).toBe(false);

      fs.mkdirSync(missingDir, { recursive: true });
      fs.writeFileSync(
        themePath,
        JSON.stringify({ version: 1, name: "Reloaded", colors: { primary: "#89b4fa" } }),
        "utf8",
      );

      const reloaded = await watcher.reload();
      expect(reloaded.status).toBe("valid");
      expect(watcher.isWatching()).toBe(true);
    } finally {
      watcher.dispose();
    }
  });

  it("reloads live across atomic temp+rename updates, symlink swaps, deletion, and recreation", async () => {
    const dir = createTempDir();
    const themePath = path.join(dir, "theme.json");
    const observed: ExternalThemeFileState[] = [];

    const watcher = new ExternalThemeFileWatcher({
      filePath: themePath,
      debounceMs: 25,
      onChange: (state) => observed.push(state),
    });

    try {
      await watcher.start();
      expect(watcher.isWatching()).toBe(true);

      // Atomic write-to-temp + rename #1
      const tmp1 = path.join(dir, "theme.json.tmp1");
      fs.writeFileSync(
        tmp1,
        JSON.stringify({ version: 1, name: "Gen 1", polarity: "dark", colors: { primary: "#112233" } }),
        "utf8",
      );
      fs.renameSync(tmp1, themePath);

      await waitFor(() => {
        const state = watcher.getState();
        return state.status === "valid" && state.theme.name === "Gen 1";
      });

      // Atomic write-to-temp + rename #2
      const tmp2 = path.join(dir, "theme.json.tmp2");
      fs.writeFileSync(
        tmp2,
        JSON.stringify({ version: 1, name: "Gen 2", polarity: "light", colors: { primary: "#445566" } }),
        "utf8",
      );
      fs.renameSync(tmp2, themePath);

      await waitFor(() => {
        const state = watcher.getState();
        return state.status === "valid" && state.theme.name === "Gen 2";
      });

      // Deletion transitions smoothly to missing
      fs.unlinkSync(themePath);
      await waitFor(() => watcher.getState().status === "missing");

      // Symlink target + atomic symlink replacement (NixOS / Home Manager pattern)
      const targetA = path.join(dir, "store-a.json");
      const targetB = path.join(dir, "store-b.json");
      fs.writeFileSync(
        targetA,
        JSON.stringify({ version: 1, name: "Nix A", colors: { primary: "#aa0000" } }),
        "utf8",
      );
      fs.writeFileSync(
        targetB,
        JSON.stringify({ version: 1, name: "Nix B", colors: { primary: "#00aa00" } }),
        "utf8",
      );
      fs.symlinkSync(targetA, themePath);

      await waitFor(() => {
        const state = watcher.getState();
        return state.status === "valid" && state.theme.name === "Nix A";
      });

      const tmpLink = path.join(dir, "theme.json.linktmp");
      fs.symlinkSync(targetB, tmpLink);
      fs.renameSync(tmpLink, themePath);

      await waitFor(() => {
        const state = watcher.getState();
        return state.status === "valid" && state.theme.name === "Nix B";
      });

      expect(observed.some((state) => state.status === "valid" && state.theme.name === "Gen 1")).toBe(true);
      expect(observed.some((state) => state.status === "valid" && state.theme.name === "Gen 2")).toBe(true);
      expect(observed.some((state) => state.status === "missing")).toBe(true);
      expect(observed.some((state) => state.status === "valid" && state.theme.name === "Nix B")).toBe(true);
    } finally {
      watcher.dispose();
    }

    // Subsequent writes after dispose must not emit changes.
    const countAfterDispose = observed.length;
    fs.writeFileSync(
      themePath,
      JSON.stringify({ version: 1, name: "After Dispose", colors: { primary: "#999999" } }),
      "utf8",
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(observed.length).toBe(countAfterDispose);
  });

  it("reattaches watcher when the parent directory is deleted and recreated within the debounce window", async () => {
    const rootDir = createTempDir();
    const parentDir = path.join(rootDir, "tungstn");
    const themePath = path.join(parentDir, "theme.json");
    fs.mkdirSync(parentDir, { recursive: true });
    fs.writeFileSync(
      themePath,
      JSON.stringify({ version: 1, name: "V1", colors: { primary: "#112233" } }),
      "utf8",
    );

    const watcher = new ExternalThemeFileWatcher({
      filePath: themePath,
      debounceMs: 25,
      onChange: () => {},
    });

    try {
      await watcher.start();
      expect(watcher.isWatching()).toBe(true);
      expect(watcher.getState()).toMatchObject({ status: "valid", theme: { name: "V1" } });

      // Remove and immediately recreate parent directory with a new theme.json inside debounce window.
      fs.rmSync(parentDir, { recursive: true, force: true });
      fs.mkdirSync(parentDir, { recursive: true });
      fs.writeFileSync(
        themePath,
        JSON.stringify({ version: 1, name: "V2", colors: { primary: "#445566" } }),
        "utf8",
      );

      await waitFor(() => {
        const state = watcher.getState();
        return state.status === "valid" && state.theme.name === "V2";
      });

      // Subsequent atomic update inside the recreated directory must still be observed live.
      const tmpV3 = path.join(parentDir, "theme.json.tmp");
      fs.writeFileSync(
        tmpV3,
        JSON.stringify({ version: 1, name: "V3", colors: { primary: "#778899" } }),
        "utf8",
      );
      fs.renameSync(tmpV3, themePath);

      await waitFor(() => {
        const state = watcher.getState();
        return state.status === "valid" && state.theme.name === "V3";
      });
    } finally {
      watcher.dispose();
    }
  });

  it("reattaches watcher even when the recreated parent directory reuses the same dev, ino, and birthtime", async () => {
    const rootDir = createTempDir();
    const parentDir = path.join(rootDir, "tungstn");
    const themePath = path.join(parentDir, "theme.json");
    fs.mkdirSync(parentDir, { recursive: true });
    fs.writeFileSync(
      themePath,
      JSON.stringify({ version: 1, name: "V1", colors: { primary: "#112233" } }),
      "utf8",
    );

    const realStatSync = fs.statSync.bind(fs);
    const statSpy = vi.spyOn(fs, "statSync").mockImplementation(((
      targetPath: fs.PathLike,
      options?: fs.StatSyncOptions,
    ) => {
      const actual = realStatSync(targetPath, options as never);
      if (String(targetPath) === parentDir && actual) {
        const overrides = options?.bigint
          ? { dev: 1n, ino: 42n, birthtimeNs: 1000n, birthtimeMs: 1n }
          : { dev: 1, ino: 42, birthtimeMs: 1 };
        return Object.assign(Object.create(Object.getPrototypeOf(actual)), actual, overrides);
      }
      return actual;
    }) as typeof fs.statSync);

    const watcher = new ExternalThemeFileWatcher({
      filePath: themePath,
      debounceMs: 25,
      onChange: () => {},
    });

    try {
      await watcher.start();
      expect(watcher.isWatching()).toBe(true);
      expect(watcher.getState()).toMatchObject({ status: "valid", theme: { name: "V1" } });

      fs.rmSync(parentDir, { recursive: true, force: true });
      fs.mkdirSync(parentDir, { recursive: true });
      fs.writeFileSync(
        themePath,
        JSON.stringify({ version: 1, name: "V2", colors: { primary: "#445566" } }),
        "utf8",
      );

      await waitFor(() => {
        const state = watcher.getState();
        return state.status === "valid" && state.theme.name === "V2";
      });

      const tmpV3 = path.join(parentDir, "theme.json.tmp");
      fs.writeFileSync(
        tmpV3,
        JSON.stringify({ version: 1, name: "V3", colors: { primary: "#778899" } }),
        "utf8",
      );
      fs.renameSync(tmpV3, themePath);

      await waitFor(() => {
        const state = watcher.getState();
        return state.status === "valid" && state.theme.name === "V3";
      });
    } finally {
      watcher.dispose();
      statSpy.mockRestore();
    }
  });

  it("ignores late error events emitted by a superseded watcher", async () => {
    const rootDir = createTempDir();
    const parentDir = path.join(rootDir, "tungstn");
    const themePath = path.join(parentDir, "theme.json");
    fs.mkdirSync(parentDir, { recursive: true });
    fs.writeFileSync(
      themePath,
      JSON.stringify({ version: 1, name: "V1", colors: { primary: "#112233" } }),
      "utf8",
    );

    const createdWatchers: fs.FSWatcher[] = [];
    const realWatch = fs.watch.bind(fs);
    const watchSpy = vi.spyOn(fs, "watch").mockImplementation(((
      ...args: Parameters<typeof fs.watch>
    ) => {
      const handle = realWatch(...args);
      createdWatchers.push(handle);
      return handle;
    }) as typeof fs.watch);

    const watcher = new ExternalThemeFileWatcher({
      filePath: themePath,
      debounceMs: 25,
      onChange: () => {},
    });

    try {
      await watcher.start();
      expect(createdWatchers).toHaveLength(1);
      const staleHandle = createdWatchers[0];
      if (!staleHandle) throw new Error("Expected initial watcher handle");

      // Replace the watcher via reload() so staleHandle is superseded.
      await watcher.reload();
      expect(createdWatchers).toHaveLength(2);
      const activeHandle = createdWatchers[1];
      if (!activeHandle) throw new Error("Expected reloaded watcher handle");
      const activeCloseSpy = vi.spyOn(activeHandle, "close");

      // Emit a late error on the superseded watcher while a new read is in flight.
      fs.writeFileSync(
        themePath,
        JSON.stringify({ version: 1, name: "V2", colors: { primary: "#445566" } }),
        "utf8",
      );
      const pendingReload = watcher.reload();
      expect(createdWatchers).toHaveLength(3);
      const latestHandle = createdWatchers[2];
      if (!latestHandle) throw new Error("Expected latest watcher handle");
      const latestCloseSpy = vi.spyOn(latestHandle, "close");

      staleHandle.emit("error", new Error("late stale watcher error"));

      const reloaded = await pendingReload;
      expect(reloaded).toMatchObject({ status: "valid", theme: { name: "V2" } });
      expect(watcher.isWatching()).toBe(true);
      expect(createdWatchers).toHaveLength(3);
      expect(latestCloseSpy).not.toHaveBeenCalled();
      expect(activeCloseSpy).toHaveBeenCalledTimes(1);

      // Confirm the latest watcher still observes subsequent live updates.
      const tmpV3 = path.join(parentDir, "theme.json.tmp");
      fs.writeFileSync(
        tmpV3,
        JSON.stringify({ version: 1, name: "V3", colors: { primary: "#778899" } }),
        "utf8",
      );
      fs.renameSync(tmpV3, themePath);

      await waitFor(() => {
        const state = watcher.getState();
        return state.status === "valid" && state.theme.name === "V3";
      });
    } finally {
      watcher.dispose();
      watchSpy.mockRestore();
    }
  });

  it("retries attaching the watcher after reading a valid file when the initial fs.watch fails transiently", async () => {
    const rootDir = createTempDir();
    const parentDir = path.join(rootDir, "tungstn");
    const themePath = path.join(parentDir, "theme.json");
    fs.mkdirSync(parentDir, { recursive: true });
    fs.writeFileSync(
      themePath,
      JSON.stringify({ version: 1, name: "V1", colors: { primary: "#112233" } }),
      "utf8",
    );

    const realWatch = fs.watch.bind(fs);
    let watchAttempts = 0;
    const watchSpy = vi.spyOn(fs, "watch").mockImplementation(((
      ...args: Parameters<typeof fs.watch>
    ) => {
      watchAttempts += 1;
      if (watchAttempts === 1) {
        const error = new Error("ENOENT: no such file or directory") as NodeJS.ErrnoException;
        error.code = "ENOENT";
        throw error;
      }
      return realWatch(...args);
    }) as typeof fs.watch);

    const watcher = new ExternalThemeFileWatcher({
      filePath: themePath,
      debounceMs: 25,
      onChange: () => {},
    });

    try {
      const initial = await watcher.start();
      expect(initial).toMatchObject({ status: "valid", theme: { name: "V1" } });
      expect(watchAttempts).toBe(2);
      expect(watcher.isWatching()).toBe(true);

      // Confirm the retried watcher receives subsequent updates live.
      const tmpV2 = path.join(parentDir, "theme.json.tmp");
      fs.writeFileSync(
        tmpV2,
        JSON.stringify({ version: 1, name: "V2", colors: { primary: "#445566" } }),
        "utf8",
      );
      fs.renameSync(tmpV2, themePath);

      await waitFor(() => {
        const state = watcher.getState();
        return state.status === "valid" && state.theme.name === "V2";
      });
    } finally {
      watcher.dispose();
      watchSpy.mockRestore();
    }
  });
});
