import { access, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CHUNK_BYTES, MAX_EMOTICON_BYTES, MAX_ROLE_ICON_BYTES, UploadFileGrants } from "./upload-file-grants";

const tempRoots: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

afterEach(async () => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("UploadFileGrants", () => {
  it("allows attachment grants larger than 256 MiB and 512 MiB total while keeping the 50 MiB avatar cap", async () => {
    const root = await makeTempDir("tungstn-upload-grants-");
    const grants = new UploadFileGrants(() => root);

    const first = await grants.begin(1, "attachment", 400 * 1024 * 1024);
    const second = await grants.begin(1, "attachment", 600 * 1024 * 1024);

    await expect(grants.begin(1, "avatar", 50 * 1024 * 1024 + 1)).rejects.toThrow("50 MB");
    const avatar = await grants.begin(1, "avatar", 50 * 1024 * 1024);

    await expect(grants.begin(1, "emoticon", MAX_EMOTICON_BYTES + 1)).rejects.toThrow("8 MiB");
    const emoticon = await grants.begin(1, "emoticon", MAX_EMOTICON_BYTES);

    await expect(grants.begin(1, "role-icon", MAX_ROLE_ICON_BYTES + 1)).rejects.toThrow("8 MiB");
    const roleIcon = await grants.begin(1, "role-icon", MAX_ROLE_ICON_BYTES);

    await grants.discard(1, first);
    await grants.discard(1, second);
    await grants.discard(1, avatar);
    await grants.discard(1, emoticon);
    await grants.discard(1, roleIcon);
  });

  it("enforces the concurrent grant cap", async () => {
    const root = await makeTempDir("tungstn-upload-grants-");
    const grants = new UploadFileGrants(() => root);

    const ids: string[] = [];
    for (let index = 0; index < 32; index += 1) {
      ids.push(await grants.begin(1, "attachment", 0));
    }
    await expect(grants.begin(1, "attachment", 0)).rejects.toThrow("Too many pending file transfers");

    await grants.discardAllForOwner(1);
    const afterCleanup = await grants.begin(1, "attachment", 0);
    await grants.discard(1, afterCleanup);
  });

  it("stages multi-chunk files across a single write handle and supports 0-byte files", async () => {
    const root = await makeTempDir("tungstn-upload-grants-");
    const grants = new UploadFileGrants(() => root);

    const emptyId = await grants.begin(7, "attachment", 0);
    const emptyBytes = await grants.withFile(7, emptyId, "attachment", filePath => readFile(filePath));
    expect(emptyBytes.byteLength).toBe(0);
    expect(await exists(path.join(root, emptyId))).toBe(false);

    const part1 = Buffer.alloc(CHUNK_BYTES, 0x41);
    const part2 = Buffer.from("tail-bytes-12345");
    const total = part1.byteLength + part2.byteLength;
    const grantId = await grants.begin(7, "attachment", total);
    await grants.append(7, grantId, part1);
    await grants.append(7, grantId, part2);

    const staged = await grants.withFile(7, grantId, "attachment", filePath => readFile(filePath));
    expect(staged.equals(Buffer.concat([part1, part2]))).toBe(true);
    expect(await exists(path.join(root, grantId))).toBe(false);
  });

  it("retains a grant on error only when retainOnError is set, then deletes on success", async () => {
    const root = await makeTempDir("tungstn-upload-grants-");
    const grants = new UploadFileGrants(() => root);

    const ephemeralId = await grants.begin(2, "attachment", 4);
    await grants.append(2, ephemeralId, Buffer.from("test"));
    await expect(
      grants.withFile(2, ephemeralId, "attachment", async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(await exists(path.join(root, ephemeralId))).toBe(false);

    const retryableId = await grants.begin(2, "attachment", 9);
    await grants.append(2, retryableId, Buffer.from("retryable"));
    await expect(
      grants.withFile(
        2,
        retryableId,
        "attachment",
        async () => {
          throw new Error("metadata failed");
        },
        { retainOnError: true },
      ),
    ).rejects.toThrow("metadata failed");
    expect(await exists(path.join(root, retryableId, "source"))).toBe(true);

    const retryBytes = await grants.withFile(
      2,
      retryableId,
      "attachment",
      filePath => readFile(filePath),
      { retainOnError: true },
    );
    expect(retryBytes.toString("utf8")).toBe("retryable");
    expect(await exists(path.join(root, retryableId))).toBe(false);
  });

  it("deletes an in-flight retained grant once it unwinds when discard is requested", async () => {
    const root = await makeTempDir("tungstn-upload-grants-");
    const grants = new UploadFileGrants(() => root);

    const grantId = await grants.begin(3, "attachment", 5);
    await grants.append(3, grantId, Buffer.from("hello"));

    let releaseAction!: () => void;
    const actionStarted = new Promise<void>(resolve => {
      releaseAction = resolve;
    });
    let rejectAction!: (error: Error) => void;
    const actionGate = new Promise<never>((_resolve, reject) => {
      rejectAction = reject;
    });

    const uploadPromise = grants.withFile(
      3,
      grantId,
      "attachment",
      async () => {
        releaseAction();
        return actionGate;
      },
      { retainOnError: true },
    );

    await actionStarted;
    await grants.discard(3, grantId);
    rejectAction(new Error("cancelled"));

    await expect(uploadPromise).rejects.toThrow("cancelled");
    expect(await exists(path.join(root, grantId))).toBe(false);
  });

  it("cleans up only the target owner grants on discardAllForOwner", async () => {
    const root = await makeTempDir("tungstn-upload-grants-");
    const grants = new UploadFileGrants(() => root);

    const owner1Grant = await grants.begin(10, "attachment", 3);
    await grants.append(10, owner1Grant, Buffer.from("one"));
    const owner2Grant = await grants.begin(20, "attachment", 3);
    await grants.append(20, owner2Grant, Buffer.from("two"));

    await grants.discardAllForOwner(10);

    expect(await exists(path.join(root, owner1Grant))).toBe(false);
    expect(await exists(path.join(root, owner2Grant, "source"))).toBe(true);

    const owner2Bytes = await grants.withFile(20, owner2Grant, "attachment", filePath => readFile(filePath));
    expect(owner2Bytes.toString("utf8")).toBe("two");
  });

  it("snapshots selected regular files across multiple chunks and rejects symlinks", async () => {
    const root = await makeTempDir("tungstn-upload-grants-");
    const sourceDir = await makeTempDir("tungstn-upload-source-");
    const grants = new UploadFileGrants(() => root);

    const sourceFile = path.join(sourceDir, "archive.bin");
    const payload = Buffer.alloc(CHUNK_BYTES + 128, 0x5a);
    await writeFile(sourceFile, payload);

    const picked = await grants.selected(5, "attachment", sourceFile);
    expect(picked.filename).toBe("archive.bin");
    expect(picked.size).toBe(payload.byteLength);

    const staged = await grants.withFile(5, picked.grantId, "attachment", filePath => readFile(filePath));
    expect(staged.equals(payload)).toBe(true);

    const linkPath = path.join(sourceDir, "link.bin");
    await symlink(sourceFile, linkPath);
    await expect(grants.selected(5, "attachment", linkPath)).rejects.toThrow("Select a regular file");
  });

  it("aborts and cleans up in-flight begin and 0-byte selected grants when discardAllForOwner runs concurrently", async () => {
    const root = await makeTempDir("tungstn-upload-grants-");
    const sourceDir = await makeTempDir("tungstn-upload-source-");
    const grants = new UploadFileGrants(() => root);
    await grants.initialize();

    // Concurrent discardAllForOwner while begin() is awaiting mkdir/open.
    const beginPromise = grants.begin(42, "attachment", 1024);
    await grants.discardAllForOwner(42);
    await expect(beginPromise).rejects.toThrow("File grant was discarded");
    expect(await readdir(root)).toEqual([]);

    // Concurrent discardAllForOwner during 0-byte selected() (which skips append()).
    const emptyFile = path.join(sourceDir, "empty.txt");
    await writeFile(emptyFile, "");
    const selectPromise = grants.selected(43, "attachment", emptyFile);
    await grants.discardAllForOwner(43);
    const result = await selectPromise.then(
      picked => ({ ok: true as const, picked }),
      error => ({ ok: false as const, error }),
    );
    if (result.ok) {
      // If selected() completed before discardAllForOwner was scheduled, cleanup still discards it.
      await grants.discardAllForOwner(43);
    }
    expect(await readdir(root)).toEqual([]);
  });

  it("defers retryable EBUSY/EPERM removal without masking caller errors and cleans up on retry", async () => {
    const root = await makeTempDir("tungstn-upload-grants-");
    let removeAttempts = 0;
    const grants = new UploadFileGrants(
      () => root,
      60_000,
      async (directory) => {
        removeAttempts += 1;
        if (removeAttempts === 1) {
          throw Object.assign(new Error("resource busy or locked"), { code: "EBUSY" });
        }
        await rm(directory, { recursive: true, force: true });
      },
      [15, 30],
    );

    const grantId = await grants.begin(8, "attachment", 4);
    await grants.append(8, grantId, Buffer.from("busy"));
    await expect(
      grants.withFile(8, grantId, "attachment", async () => {
        throw new Error("Image preparation was cancelled.");
      }),
    ).rejects.toThrow("Image preparation was cancelled.");

    expect(removeAttempts).toBe(1);
    // Grant entry is already freed immediately; background retry removes the directory.
    await expect(grants.discard(8, grantId)).rejects.toThrow("File grant is unavailable");
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(removeAttempts).toBe(2);
    expect(await exists(path.join(root, grantId))).toBe(false);
  });
});
