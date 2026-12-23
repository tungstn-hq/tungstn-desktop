import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  userData: "",
  available: true,
  backend: "gnome_libsecret",
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
}));

vi.mock("electron", () => ({
  app: { getPath: () => state.userData },
  ipcMain: {
    handle: (channel: string, listener: (...args: unknown[]) => unknown) => {
      state.handlers.set(channel, listener);
    },
  },
  safeStorage: {
    isEncryptionAvailable: () => state.available,
    getSelectedStorageBackend: () => state.backend,
    encryptString: (value: string) => Buffer.from(value, "utf8"),
    decryptString: (value: Buffer) => value.toString("utf8"),
  },
}));

import { registerLocalDraftIpc } from "./local-draft-ipc";

const sampleDraft = {
  version: 1,
  roomId: "!room:example.org",
  revision: 1,
  text: "secret draft text",
  reply: null,
  updatedAt: 1_700_000_000_000,
};

describe("registerLocalDraftIpc Linux secure storage allowlist", () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");

  beforeEach(() => {
    state.userData = mkdtempSync(path.join(os.tmpdir(), "tungstn-local-draft-ipc-"));
    state.available = true;
    state.backend = "gnome_libsecret";
    state.handlers.clear();
    Object.defineProperty(process, "platform", { configurable: true, value: "linux" });
    registerLocalDraftIpc(() => true);
  });

  afterEach(() => {
    if (originalPlatform) {
      Object.defineProperty(process, "platform", originalPlatform);
    }
    rmSync(state.userData, { recursive: true, force: true });
  });

  it("rejects unknown and basic_text Linux storage backends", async () => {
    const read = state.handlers.get("draft-read")!;
    const write = state.handlers.get("draft-write")!;
    const { epoch } = (await Promise.resolve(
      read({}, "alice", "!room:example.org"),
    )) as { epoch: string };
    for (const backend of ["unknown", "basic_text", "plaintext"]) {
      state.backend = backend;
      state.available = true;
      await expect(
        Promise.resolve().then(() => write({}, "alice", epoch, sampleDraft)),
      ).rejects.toThrow("Secure draft storage is unavailable");
    }
  });

  it("permits allowlisted Linux secure storage backends when encryption is available", async () => {
    const write = state.handlers.get("draft-write")!;
    const read = state.handlers.get("draft-read")!;
    const { epoch } = (await Promise.resolve(
      read({}, "alice", "!room:example.org"),
    )) as { epoch: string };

    let revision = 1;
    for (const backend of ["gnome_libsecret", "kwallet6"]) {
      state.backend = backend;
      state.available = true;
      await Promise.resolve(
        write({}, "alice", epoch, { ...sampleDraft, revision }),
      );
      revision += 1;
      const snapshot = (await Promise.resolve(
        read({}, "alice", "!room:example.org"),
      )) as { draft?: { text?: string } | null };
      expect(snapshot.draft?.text).toBe("secret draft text");
    }

    state.backend = "kwallet6";
    state.available = false;
    await expect(
      Promise.resolve().then(() =>
        write({}, "alice", epoch, { ...sampleDraft, revision }),
      ),
    ).rejects.toThrow("Secure draft storage is unavailable");
  });
});
