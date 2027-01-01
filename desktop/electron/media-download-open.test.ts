import { createHash } from "node:crypto";
import { assertAccountMayWrite, recordHardRetirement, retryRetiredAccountCleanup } from "./retired-account-cleanup";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BrowserWindow } from "electron";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { downloadKeyClientId } from "./download-key";
import {
  clearAccountDownloads,
  getMediaDownloadStatus,
  openMediaDownload,
  recordCompletedMediaDownload,
} from "./media-download-registry";
import { revealDownloadOnly, sanitizeDownloadFilename } from "./download-filename";

const { getPath, openPath, showItemInFolder, showMessageBox } = vi.hoisted(() => ({
  getPath: vi.fn(), openPath: vi.fn(), showItemInFolder: vi.fn(), showMessageBox: vi.fn(),
}));
vi.mock("electron", () => ({ app: { getPath }, dialog: { showMessageBox }, shell: { openPath, showItemInFolder } }));

let directory: string;
const parent = { isDestroyed: () => false } as BrowserWindow;
beforeAll(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "tungstn-download-open-"));
  getPath.mockReturnValue(directory);
});
afterAll(() => rm(directory, { recursive: true, force: true }));
beforeEach(() => {
  vi.clearAllMocks();
  openPath.mockResolvedValue("");
});

async function recordDownload(mediaKey: string, savedName: string) {
  const file = path.join(directory, savedName);
  const content = Buffer.from("test fixture");
  await writeFile(file, content);
  const sha256 = createHash("sha256").update(content).digest("hex");
  const clientId = downloadKeyClientId(mediaKey)!;
  await recordCompletedMediaDownload({
    clientId,
    filePath: file,
    filename: "suggested.txt",
    generation: 0,
    mediaKey,
    sha256,
    size: content.byteLength,
  });
  return file;
}

describe("download opening", () => {
  it("cleans control characters, NTFS invalid chars, Windows reserved names, UTF-16 surrogates, and classifies extensions", () => {
    expect(sanitizeDownloadFilename(" \u2066bill\u202e\u007f    (1).pdf\u0000\u2069 ")).toBe("bill (1).pdf");
    expect(sanitizeDownloadFilename("ab\u0080\u009f\u200b\u200c\u200d\ufeffcd")).toBe("abcd");
    expect(sanitizeDownloadFilename('a<b>c:d"e|f?g*h/i\\j.txt')).toBe("a_b_c_d_e_f_g_h_i_j.txt");
    expect(sanitizeDownloadFilename("...leading.and.trailing...   ")).toBe("leading.and.trailing");
    expect(sanitizeDownloadFilename("CON .tar.gz")).toBe("_CON .tar.gz");
    expect(sanitizeDownloadFilename("con.txt")).toBe("_con.txt");
    expect(sanitizeDownloadFilename("LPT9")).toBe("_LPT9");
    expect(sanitizeDownloadFilename("nul.pdf")).toBe("_nul.pdf");
    expect(sanitizeDownloadFilename("   ...   ")).toBe("attachment");
    expect(sanitizeDownloadFilename(null)).toBe("attachment");

    // UTF-16 surrogate-safe truncation to 180 chars preserving up to 32-char extension.
    const surrogateEdge = `${"a".repeat(175)}\uD83D\uDE00.txt`;
    const truncatedWithExt = sanitizeDownloadFilename(surrogateEdge);
    expect(truncatedWithExt).toBe(`${"a".repeat(175)}.txt`);
    expect(truncatedWithExt.length).toBeLessThanOrEqual(180);

    const longExt = `${"a".repeat(180)}.${"b".repeat(40)}`;
    expect(sanitizeDownloadFilename(longExt)).toBe("a".repeat(180));

    const maxExt = `${"a".repeat(180)}.${"b".repeat(31)}`;
    expect(sanitizeDownloadFilename(maxExt)).toBe(`${"a".repeat(148)}.${"b".repeat(31)}`);

    expect(revealDownloadOnly("readme")).toBe(true);
    expect(revealDownloadOnly("readme.TxT")).toBe(false);
    for (const extension of "exe msi bat cmd ps1 vbs vbe js jse wsf wsh scr com pif lnk hta cpl reg jar app command pkg dmg sh desktop AppImage html htm svg xhtml iso img unknown terminal tool msix chm appinstaller library-ms xlsm py deb run".split(" ")) {
      expect(revealDownloadOnly(`example.${extension.toUpperCase()}`)).toBe(true);
    }
  });

  it("refuses shell.openPath if account retires or generation bumps while open confirmation dialog is open", async () => {
    const key = "dialog-race~fnv1a:00000009";
    await recordDownload(key, "dialog-race.txt");
    let allowWrite = true;
    showMessageBox.mockImplementationOnce(async () => {
      allowWrite = false;
      return { response: 1 };
    });

    const result = await openMediaDownload(key, "open", parent, () => {
      if (!allowWrite) throw new Error("Account retirement in progress");
    });
    expect(result).toEqual({ ok: false, reason: "missing" });
    expect(openPath).not.toHaveBeenCalled();

    const key2 = "dialog-gen-race~fnv1a:0000000a";
    await recordDownload(key2, "dialog-gen-race.txt");
    showMessageBox.mockImplementationOnce(async () => {
      await clearAccountDownloads("dialog-gen-race");
      return { response: 1 };
    });
    const result2 = await openMediaDownload(key2, "open", parent);
    expect(result2).toEqual({ ok: false, reason: "missing" });
    expect(openPath).not.toHaveBeenCalled();
  });

  it("only reveals files whose saved extension requires it", async () => {
    const file = await recordDownload("alice~fnv1a:00000001", "fixture.Js");
    expect(await openMediaDownload("alice~fnv1a:00000001", "open", parent)).toEqual({ ok: true });
    expect(showItemInFolder).toHaveBeenCalledWith(file);
    expect(showMessageBox).not.toHaveBeenCalled();
    expect(openPath).not.toHaveBeenCalled();
  });

  it("opens an ordinary file only after native confirmation of its actual name", async () => {
    const file = await recordDownload("alice~fnv1a:00000002", "notes (1).txt");
    showMessageBox.mockResolvedValueOnce({ response: 0 }).mockResolvedValueOnce({ response: 1 });
    expect(await openMediaDownload("alice~fnv1a:00000002", "open", parent)).toEqual({ ok: false, reason: "cancelled" });
    expect(showMessageBox).toHaveBeenCalledWith(parent, expect.objectContaining({
      cancelId: 0, defaultId: 0, detail: "notes (1).txt\n.txt",
    }));
    expect(openPath).not.toHaveBeenCalled();
    expect(await openMediaDownload("alice~fnv1a:00000002", "open", parent)).toEqual({ ok: true });
    expect(openPath).toHaveBeenCalledWith(file);
  });

  it("sanitizes raw shell.openPath OS error strings into a static open_failed reason without leaking local paths", async () => {
    const file = await recordDownload("alice~fnv1a:0000000b", "private-report.pdf");
    showMessageBox.mockResolvedValueOnce({ response: 1 });
    openPath.mockResolvedValueOnce(`Failed to open ${file}: No default handler registered`);

    const result = await openMediaDownload("alice~fnv1a:0000000b", "open", parent);
    expect(result).toEqual({ ok: false, reason: "open_failed" });
    expect(JSON.stringify(result)).not.toContain(file);
    expect(JSON.stringify(result)).not.toContain("private-report.pdf");
  });
  it("forgets only the revoked account and rejects its late download completion", async () => {
    const alice = "revoked~fnv1a:00000003";
    const bob = "retained~fnv1a:00000003";
    await recordDownload(alice, "shared.pdf");
    await recordDownload(bob, "shared.pdf");
    await clearAccountDownloads("revoked");
    await recordDownload(alice, "shared.pdf");
    expect((await getMediaDownloadStatus(alice)).downloaded).toBe(false);
    expect((await getMediaDownloadStatus(bob)).downloaded).toBe(true);
  });

  it("retries interrupted cleanup from the durable core marker before renderer startup", async () => {
    const revoked = "offline~fnv1a:00000005";
    const other = "active~fnv1a:00000005";
    const hash = createHash("sha256").update("offline").digest("hex");
    const otherHash = createHash("sha256").update("active").digest("hex");
    const draft = (key: string) => path.join(directory, "local-drafts-v1", key);
    for (const key of [hash, otherHash]) await mkdir(draft(key), { recursive: true });
    await writeFile(path.join(directory, ".logout-" + hash), "");
    await recordDownload(revoked, "offline.pdf");
    await recordDownload(other, "active.pdf");
    await retryRetiredAccountCleanup(directory, directory);
    await expect(access(draft(hash))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(access(draft(otherHash))).resolves.toBeUndefined();
    expect((await getMediaDownloadStatus(revoked)).downloaded).toBe(false);
    expect((await getMediaDownloadStatus(other)).downloaded).toBe(true);
  });

  it("acknowledges only the pending generation after cleanup succeeds without a renderer", async () => {
    const owner = "generation-owner";
    const hash = createHash("sha256").update(owner).digest("hex");
    const generation = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";
    const wrong = "bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb";
    const journal = path.join(directory, ".retirement-" + hash);
    const receipt = path.join(directory, ".desktop-clean-" + hash + "-" + generation);
    const draft = path.join(directory, "local-drafts-v1", hash, "draft");
    const temporaryRegistry = path.join(directory, "account-storage", "media-downloads.json." + wrong);
    await writeFile(journal, JSON.stringify({ owner, generation, store_id: null }));
    await writeFile(path.join(directory, ".desktop-clean-" + hash + "-" + wrong), "");
    await mkdir(path.dirname(draft), { recursive: true });
    await writeFile(draft, "previous generation");
    await writeFile(temporaryRegistry, "previous download registry snapshot");
    expect(() => assertAccountMayWrite(directory, directory, owner)).toThrow();
    await expect(retryRetiredAccountCleanup(directory, directory, {
      clientId: owner, clearRuntime: async () => { throw new Error("transient cleanup failure"); },
    })).rejects.toThrow();
    await expect(access(receipt)).rejects.toMatchObject({ code: "ENOENT" });
    const callback = vi.fn(async () => {});
    await Promise.all([
      retryRetiredAccountCleanup(directory, directory, { clientId: owner, clearRuntime: callback }),
      retryRetiredAccountCleanup(directory, directory, { clientId: owner, clearRuntime: callback }),
    ]);
    expect(callback).toHaveBeenCalledTimes(1);
    await expect(access(receipt)).resolves.toBeUndefined();
    await expect(access(draft)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(access(temporaryRegistry)).rejects.toMatchObject({ code: "ENOENT" });
    await rm(journal);
    await rm(receipt);
    assertAccountMayWrite(directory, directory, owner);
    await mkdir(path.dirname(draft), { recursive: true });
    await writeFile(draft, "new generation");
    await retryRetiredAccountCleanup(directory, directory, { clientId: owner, clearRuntime: callback });
    expect(await readFile(draft,"utf8")).toBe("new generation");
    expect(callback).toHaveBeenCalledTimes(1);
  });

  it("requires each Electron profile to clean its own files across native re-adoption", async () => {
    const owner = "cross-profile";
    const hash = createHash("sha256").update(owner).digest("hex");
    const generation = "cccccccc-cccc-4ccc-accc-cccccccccccc";
    const core = path.join(directory, "shared-core");
    const first = path.join(directory, "packaged");
    const second = path.join(directory, "development");
    const draft = (profile: string) => path.join(profile, "local-drafts-v1", hash, "draft");
    const registry = (profile: string) => path.join(profile, "account-storage", "media-downloads.json");
    const journal = path.join(core, ".retirement-" + hash);
    const receipt = path.join(core, ".desktop-clean-" + hash + "-" + generation);
    await mkdir(core);
    const makeRecord = (id: string) => ({
      clientId: id, downloadedAt: 1, filename: "old", mediaKey: id + "~fnv1a:00000001",
      path: "/example/" + id, sha256: "a".repeat(64), size: 1,
    });
    for (const profile of [first, second]) {
      await mkdir(path.dirname(draft(profile)), { recursive: true });
      await mkdir(path.dirname(registry(profile)), { recursive: true });
      await writeFile(draft(profile), "previous generation");
      await writeFile(registry(profile), JSON.stringify([makeRecord(owner), makeRecord("other")]));
    }
    try {
      // Separate Electron processes each have their own registry, filesystem
      // and runtime state. Only the core journal and its receipt are shared.
      vi.resetModules();
      const firstProcess = await import("./retired-account-cleanup");
      getPath.mockReturnValue(first);
      await writeFile(journal, JSON.stringify({ owner, generation }));
      await firstProcess.retryRetiredAccountCleanup(core, first);
      await expect(access(receipt)).resolves.toBeUndefined();
      await writeFile(path.join(core, ".last-retirement-" + hash), generation);
      await rm(journal);
      await rm(receipt);
      firstProcess.assertAccountMayWrite(core, first, owner);
      await mkdir(path.dirname(draft(first)), { recursive: true });
      await writeFile(draft(first), "first profile's fresh draft");

      vi.resetModules();
      const secondProcess = await import("./retired-account-cleanup");
      getPath.mockReturnValue(second);
      expect(() => secondProcess.assertAccountMayWrite(core, second, owner)).toThrow();
      secondProcess.assertAccountMayWrite(core, second, "other");
      const runtime = vi.fn(async () => {});
      await secondProcess.retryRetiredAccountCleanup(core, second, { clientId: owner, clearRuntime: runtime });
      expect(runtime).toHaveBeenCalledWith(owner, false);
      await expect(access(draft(second))).rejects.toMatchObject({ code: "ENOENT" });
      expect(JSON.parse(await readFile(registry(second), "utf8"))).toEqual([makeRecord("other")].map(r => ({ ...r, filename: "other" })));
      secondProcess.assertAccountMayWrite(core, second, owner);
      await mkdir(path.dirname(draft(second)), { recursive: true });
      await writeFile(draft(second), "second profile's fresh draft");
      await secondProcess.retryRetiredAccountCleanup(core, second, { clientId: owner, clearRuntime: runtime });
      expect(runtime).toHaveBeenCalledTimes(1);
      getPath.mockReturnValue(first);
      await firstProcess.retryRetiredAccountCleanup(core, first);
      expect(await readFile(draft(first), "utf8")).toBe("first profile's fresh draft");
      expect(await readFile(draft(second), "utf8")).toBe("second profile's fresh draft");
    } finally { getPath.mockReturnValue(directory); }
  });

  it("durably fences hard invalidation when neither native logout write is available", async () => {
    const owner = "double-failure";
    const root = path.join(directory, owner);
    const hash = createHash("sha256").update(owner).digest("hex");
    const old = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";
    const generation = "bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb";
    const next = "cccccccc-cccc-4ccc-accc-cccccccccccc";
    const proof = { generation, store_id: null };
    const runtime = path.join(root, ".account-runtime-" + hash);
    const latest = path.join(root, ".last-retirement-" + hash);
    const journal = path.join(root, ".retirement-" + hash);
    const receipt = path.join(root, ".desktop-clean-" + hash + "-" + generation);
    const pending = path.join(root, "account-storage", ".pending-hard-" + hash);
    const draft = path.join(root, "local-drafts-v1", hash, "draft");
    await mkdir(path.dirname(pending), { recursive: true });
    await mkdir(path.dirname(draft), { recursive: true });
    await writeFile(runtime, generation);
    await writeFile(latest, old);
    await writeFile(path.join(root, "account-storage", ".clean-" + hash), old);
    await writeFile(draft, "revoked contents");
    assertAccountMayWrite(root, root, owner);
    expect(recordHardRetirement(root, root, owner, proof)).toBe(true);
    expect(() => assertAccountMayWrite(root, root, owner)).toThrow();
    expect(JSON.parse(await readFile(pending, "utf8"))).toMatchObject({ owner, generation });

    await mkdir(journal);
    await mkdir(path.join(root, ".logout-" + hash + ".tmp"));
    vi.resetModules();
    const restart = await import("./retired-account-cleanup");
    const clearRuntime = vi.fn(async () => {});
    try {
      getPath.mockReturnValue(root);
      expect(() => restart.assertAccountMayWrite(root, root, owner)).toThrow();
      await restart.retryRetiredAccountCleanup(root, root, { clientId: owner, clearRuntime });
      expect(clearRuntime).toHaveBeenCalledWith(owner, true);
      await expect(access(draft)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(access(pending)).resolves.toBeUndefined();
      await expect(access(receipt)).rejects.toMatchObject({ code: "ENOENT" });
      await rm(journal, { recursive: true });
      await restart.retryRetiredAccountCleanup(root, root, { clientId: owner, clearRuntime });
      await expect(access(receipt)).resolves.toBeUndefined();
      expect(JSON.parse(await readFile(journal, "utf8"))).toEqual({ owner, ...proof });
      await expect(access(pending)).rejects.toMatchObject({ code: "ENOENT" });

      await writeFile(latest, generation);
      await writeFile(runtime, next);
      await rm(journal);
      await rm(receipt);
      restart.assertAccountMayWrite(root, root, owner);
      await mkdir(path.dirname(draft), { recursive: true });
      await writeFile(draft, "fresh contents");
      expect(restart.recordHardRetirement(root, root, owner, proof)).toBe(false);
      await restart.retryRetiredAccountCleanup(root, root, { clientId: owner, clearRuntime });
      expect(await readFile(draft, "utf8")).toBe("fresh contents");
      expect(clearRuntime).toHaveBeenCalledTimes(1);
    } finally { getPath.mockReturnValue(directory); }
  });

  it("discovers a closed profile's fallback before using the shared account from another profile", async () => {
    const owner = "offline-source";
    const hash = createHash("sha256").update(owner).digest("hex");
    const core = path.join(directory, "split-outage");
    const source = path.join(core, "profile-a");
    const destination = path.join(core, "profile-b");
    const generation = "dddddddd-dddd-4ddd-addd-dddddddddddd";
    const record = { owner, generation, store_id: null };
    const draft = (profile: string) => path.join(profile, "local-drafts-v1", hash, "draft");
    const sourceStorage = path.join(source, "account-storage");
    const fallback = path.join(sourceStorage, ".pending-hard-" + hash);
    await mkdir(sourceStorage, { recursive: true });
    await mkdir(path.dirname(draft(destination)), { recursive: true });
    await mkdir(path.dirname(draft(source)), { recursive: true });
    await writeFile(draft(source), "original profile");
    await writeFile(draft(destination), "other stale cache");
    await writeFile(path.join(core, ".account-runtime-" + hash), JSON.stringify({ generation, directory: sourceStorage }));
    await writeFile(fallback, JSON.stringify(record));
    const journal = path.join(core, ".retirement-" + hash);
    const receipt = path.join(core, ".desktop-clean-" + hash + "-" + generation);
    try {
      vi.resetModules();
      const nextProcess = await import("./retired-account-cleanup");
      getPath.mockReturnValue(destination);
      expect(() => nextProcess.assertAccountMayWrite(core, destination, owner)).toThrow();
      await expect(access(journal)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(access(path.join(core, ".logout-" + hash))).rejects.toMatchObject({ code: "ENOENT" });
      await nextProcess.retryRetiredAccountCleanup(core, destination);
      expect(JSON.parse(await readFile(journal, "utf8"))).toEqual(record);
      await expect(access(receipt)).resolves.toBeUndefined();
      await expect(access(draft(destination))).rejects.toMatchObject({ code: "ENOENT" });
      await expect(access(draft(source))).resolves.toBeUndefined();
      await expect(access(fallback)).resolves.toBeUndefined();
      await writeFile(path.join(core, ".last-retirement-" + hash), generation);
      await rm(journal);
      await rm(receipt);
      nextProcess.assertAccountMayWrite(core, destination, owner);
      await mkdir(path.dirname(draft(destination)), { recursive: true });
      await writeFile(draft(destination), "fresh");

      vi.resetModules();
      const returningProcess = await import("./retired-account-cleanup");
      getPath.mockReturnValue(source);
      expect(() => returningProcess.assertAccountMayWrite(core, source, owner)).toThrow();
      await returningProcess.retryRetiredAccountCleanup(core, source);
      returningProcess.assertAccountMayWrite(core, source, owner);
      await expect(access(draft(source))).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(draft(destination), "utf8")).toBe("fresh");
    } finally { getPath.mockReturnValue(directory); }
  });

});
