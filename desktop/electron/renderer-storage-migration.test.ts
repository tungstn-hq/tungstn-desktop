import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "electron";

interface SimulatedOriginStorage {
  entries: Map<string, string>;
}

const mocks = vi.hoisted(() => ({
  createdViews: [] as Array<{
    options: unknown;
    closed: boolean;
    loadedFiles: string[];
    loadedUrls: string[];
  }>,
  fileOrigin: new Map<string, string>(),
  appOrigin: new Map<string, string>(),
  failOnAppLoad: false,
  onLoadFile: null as null | ((filePath: string) => void),
}));

function makeLocalStorageAdapter(store: SimulatedOriginStorage["entries"]) {
  return {
    getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
    setItem: (key: string, value: string) => {
      store.set(key, String(value));
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
    clear: () => {
      store.clear();
    },
    [Symbol.iterator]: () => store.entries(),
  };
}

function makeObjectEntriesLocalStorage(store: Map<string, string>) {
  return new Proxy(makeLocalStorageAdapter(store), {
    ownKeys: () => Array.from(store.keys()),
    getOwnPropertyDescriptor: (_target, prop) => (
      typeof prop === "string" && store.has(prop)
        ? { enumerable: true, configurable: true, value: store.get(prop) }
        : undefined
    ),
    get: (target, prop, receiver) => {
      if (typeof prop === "string" && !(prop in target) && store.has(prop)) {
        return store.get(prop);
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}

vi.mock("electron", () => ({
  WebContentsView: class MockWebContentsView {
    private currentOrigin: "file" | "app" | null = null;
    private readonly record: {
      options: unknown;
      closed: boolean;
      loadedFiles: string[];
      loadedUrls: string[];
    };

    readonly webContents = {
      loadFile: async (filePath: string) => {
        mocks.onLoadFile?.(filePath);
        this.record.loadedFiles.push(filePath);
        this.currentOrigin = "file";
      },
      loadURL: async (url: string) => {
        this.record.loadedUrls.push(url);
        if (mocks.failOnAppLoad) {
          throw new Error("Simulated app origin load failure");
        }
        this.currentOrigin = "app";
      },
      executeJavaScript: async (code: string) => {
        const store = this.currentOrigin === "file" ? mocks.fileOrigin : mocks.appOrigin;
        return vm.runInNewContext(code, {
          localStorage: makeObjectEntriesLocalStorage(store),
        });
      },
      close: () => {
        this.record.closed = true;
      },
    };

    constructor(options: unknown) {
      this.record = { options, closed: false, loadedFiles: [], loadedUrls: [] };
      mocks.createdViews.push(this.record);
    }
  },
}));

import { migrateFileOriginStorage } from "./renderer-storage-migration";

describe("migrateFileOriginStorage", () => {
  let tempDir: string;
  let distDir: string;
  let sessionDataDir: string;

  beforeEach(() => {
    mocks.createdViews.length = 0;
    mocks.fileOrigin.clear();
    mocks.appOrigin.clear();
    mocks.failOnAppLoad = false;
    mocks.onLoadFile = null;
    tempDir = mkdtempSync(path.join(os.tmpdir(), "tungstn-storage-migration-"));
    distDir = path.join(tempDir, "dist");
    sessionDataDir = path.join(tempDir, "session-data");
    mkdirSync(distDir, { recursive: true });
    mkdirSync(sessionDataDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  function createLegacyLevelDbMarker() {
    const leveldb = path.join(sessionDataDir, "Local Storage", "leveldb");
    mkdirSync(leveldb, { recursive: true });
    writeFileSync(path.join(leveldb, "CURRENT"), "MANIFEST-000001\n");
  }

  function makeMockSession() {
    const flushStorageData = vi.fn();
    const clearStorageData = vi.fn(async (opts: { origin?: string; storages?: string[] }) => {
      if (opts.origin === "file://" && opts.storages?.includes("localstorage")) {
        mocks.fileOrigin.clear();
      }
    });
    return {
      flushStorageData,
      clearStorageData,
      session: { flushStorageData, clearStorageData } as unknown as Session,
    };
  }

  it("migrates legacy file:// localStorage to tungstn-app:// without overwriting existing app keys, flushes, clears file://, and marks done", async () => {
    createLegacyLevelDbMarker();
    mocks.fileOrigin.set("theme", "dark");
    mocks.fileOrigin.set("tungstn.active_client_id", "alice@example.org");
    mocks.appOrigin.set("theme", "already-updated");

    const { session, flushStorageData, clearStorageData } = makeMockSession();

    await migrateFileOriginStorage(session, distDir, sessionDataDir);

    expect(mocks.createdViews).toHaveLength(2);
    const readerView = mocks.createdViews[0]!;
    const writerView = mocks.createdViews[1]!;
    expect(readerView.options).toEqual({
      webPreferences: {
        session,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: false,
      },
    });
    expect(writerView.options).toEqual({
      webPreferences: {
        session,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
      },
    });
    expect(readerView.loadedFiles).toEqual([path.join(distDir, "storage-migration.html")]);
    expect(readerView.loadedUrls).toEqual([]);
    expect(readerView.closed).toBe(true);
    expect(writerView.loadedFiles).toEqual([]);
    expect(writerView.loadedUrls).toEqual(["tungstn-app://renderer/storage-migration.html"]);
    expect(writerView.closed).toBe(true);

    expect(mocks.appOrigin.get("theme")).toBe("already-updated");
    expect(mocks.appOrigin.get("tungstn.active_client_id")).toBe("alice@example.org");
    expect(mocks.fileOrigin.size).toBe(0);
    expect(flushStorageData).toHaveBeenCalledTimes(1);
    expect(clearStorageData).toHaveBeenCalledExactlyOnceWith({
      origin: "file://",
      storages: ["localstorage"],
    });

    const marker = path.join(sessionDataDir, ".app-origin-storage-v1");
    expect(existsSync(marker)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(marker).mode & 0o777).toBe(0o600);
    }

    // Re-running after completion short-circuits without creating a view.
    await migrateFileOriginStorage(session, distDir, sessionDataDir);
    expect(mocks.createdViews).toHaveLength(2);
  });

  it("writes the marker without launching a view on a fresh profile lacking LevelDB", async () => {
    const { session, flushStorageData, clearStorageData } = makeMockSession();

    await migrateFileOriginStorage(session, distDir, sessionDataDir);

    expect(mocks.createdViews).toHaveLength(0);
    expect(flushStorageData).not.toHaveBeenCalled();
    expect(clearStorageData).not.toHaveBeenCalled();
    expect(existsSync(path.join(sessionDataDir, ".app-origin-storage-v1"))).toBe(true);
  });

  it("closes the view, preserves legacy file:// data, and allows retry when migration fails mid-flight", async () => {
    createLegacyLevelDbMarker();
    mocks.fileOrigin.set("tungstn.active_client_id", "alice@example.org");
    mocks.failOnAppLoad = true;
    const { session, clearStorageData } = makeMockSession();

    await expect(migrateFileOriginStorage(session, distDir, sessionDataDir)).rejects.toThrow(
      "Simulated app origin load failure",
    );

    expect(mocks.createdViews).toHaveLength(2);
    expect(mocks.createdViews[0]!.closed).toBe(true);
    expect(mocks.createdViews[1]!.closed).toBe(true);
    expect(existsSync(path.join(sessionDataDir, ".app-origin-storage-v1"))).toBe(false);
    expect(clearStorageData).not.toHaveBeenCalled();
    expect(mocks.fileOrigin.get("tungstn.active_client_id")).toBe("alice@example.org");

    // Retry succeeds cleanly once the app origin becomes reachable.
    mocks.failOnAppLoad = false;
    await migrateFileOriginStorage(session, distDir, sessionDataDir);
    expect(mocks.appOrigin.get("tungstn.active_client_id")).toBe("alice@example.org");
    expect(mocks.fileOrigin.size).toBe(0);
    expect(existsSync(path.join(sessionDataDir, ".app-origin-storage-v1"))).toBe(true);
  });

  it("stages storage-migration.html outside app.asar into sessionData and removes the temp file after migration", async () => {
    createLegacyLevelDbMarker();
    const asarDistDir = path.join(tempDir, "app.asar", "dist");
    mkdirSync(asarDistDir, { recursive: true });
    const html = "<!doctype html><title>Tungstn</title>\n";
    writeFileSync(path.join(asarDistDir, "storage-migration.html"), html, "utf8");
    mocks.fileOrigin.set("theme", "dark");

    let observedPath = "";
    let observedContent = "";
    let observedMode = 0;
    mocks.onLoadFile = (filePath) => {
      observedPath = filePath;
      observedContent = readFileSync(filePath, "utf8");
      observedMode = statSync(filePath).mode & 0o777;
    };

    const { session } = makeMockSession();
    await migrateFileOriginStorage(session, asarDistDir, sessionDataDir);

    expect(path.dirname(observedPath)).toBe(sessionDataDir);
    expect(path.basename(observedPath)).toMatch(/^\.storage-migration-[0-9a-f-]+\.html$/);
    expect(observedContent).toBe(html);
    if (process.platform !== "win32") {
      expect(observedMode).toBe(0o600);
    }
    expect(existsSync(observedPath)).toBe(false);
    expect(readdirSync(sessionDataDir).filter(name => name.startsWith(".storage-migration-"))).toEqual([]);
    expect(mocks.appOrigin.get("theme")).toBe("dark");
  });
});
