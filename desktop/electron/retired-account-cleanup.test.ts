import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearResumableDownloadIndexCache,
  clearVerifiedMediaDownloadCache,
  mediaDownloadResumeKey,
} from "./media-download-registry";
import { retryRetiredAccountCleanup } from "./retired-account-cleanup";

const { getPath } = vi.hoisted(() => ({
  getPath: vi.fn(),
}));

vi.mock("electron", () => ({
  app: { getPath },
  dialog: { showMessageBox: vi.fn() },
  shell: { openPath: vi.fn(), showItemInFolder: vi.fn() },
}));

let rootDir: string;

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function makeMediaKey(clientId: string, label: string): string {
  return `${encodeURIComponent(clientId)}~sha256:${sha256Hex(label)}`;
}

async function writeResumablePair(
  stagingDir: string,
  clientId: string,
  resumeKey: string,
  payload = "decrypted-e2ee-partial-bytes",
): Promise<{ metaPath: string; partPath: string }> {
  await mkdir(stagingDir, { recursive: true });
  const partPath = path.join(stagingDir, `tungstn-res-${resumeKey}.part`);
  const metaPath = path.join(stagingDir, `tungstn-res-${resumeKey}.meta.json`);
  await writeFile(partPath, payload);
  await writeFile(
    metaPath,
    JSON.stringify({
      bytesWritten: Buffer.byteLength(payload),
      clientId,
      contentType: "video/mp4",
      encrypted: true,
      etag: null,
      lastModified: null,
      resumeKey,
      sourceHash: "a".repeat(64),
      totalBytes: 1024,
      updatedAtMs: Date.now(),
      version: 1,
    }),
  );
  return { metaPath, partPath };
}

beforeAll(async () => {
  rootDir = await mkdtemp(path.join(tmpdir(), "tungstn-retired-cleanup-"));
});

afterAll(async () => {
  await rm(rootDir, { recursive: true, force: true });
});

beforeEach(() => {
  vi.clearAllMocks();
  clearVerifiedMediaDownloadCache();
  clearResumableDownloadIndexCache();
});

describe("retired-account-cleanup decrypted staging partial purge", () => {
  it("purges decrypted .part/.meta.json and resumable index entries during offline hard retirement while preserving other accounts and permission markers", async () => {
    const caseDir = path.join(rootDir, "hard-retirement");
    const coreDir = path.join(caseDir, "core");
    const userDataDir = path.join(caseDir, "profile");
    const stagingDir = path.join(userDataDir, "download-staging");
    const accountStorageDir = path.join(userDataDir, "account-storage");
    await mkdir(coreDir, { recursive: true });
    await mkdir(accountStorageDir, { recursive: true });
    getPath.mockReturnValue(userDataDir);

    const retiredOwner = "alice-retired";
    const activeOwner = "bob-active";
    const retiredHash = sha256Hex(retiredOwner);
    const generation = "11111111-1111-4111-8111-111111111111";

    const aliceMediaKey = makeMediaKey(retiredOwner, "secret-video");
    const bobMediaKey = makeMediaKey(activeOwner, "bob-video");
    const aliceResumeKey = mediaDownloadResumeKey(aliceMediaKey);
    const bobResumeKey = mediaDownloadResumeKey(bobMediaKey);

    const aliceFiles = await writeResumablePair(stagingDir, retiredOwner, aliceResumeKey);
    const bobFiles = await writeResumablePair(stagingDir, activeOwner, bobResumeKey, "bob-data");
    const permV1 = path.join(stagingDir, ".private-permissions-v1");
    const permV2 = path.join(stagingDir, ".private-permissions-v2");
    await writeFile(permV1, "");
    await writeFile(permV2, "");

    const resumableIndexPath = path.join(accountStorageDir, "resumable-downloads.json");
    await writeFile(
      resumableIndexPath,
      JSON.stringify({
        [aliceResumeKey]: { clientId: retiredOwner, filename: "secret.mp4", mediaKey: aliceMediaKey },
        [bobResumeKey]: { clientId: activeOwner, filename: "bob.mp4", mediaKey: bobMediaKey },
      }),
    );

    const journal = path.join(coreDir, `.retirement-${retiredHash}`);
    const receipt = path.join(coreDir, `.desktop-clean-${retiredHash}-${generation}`);
    const stamp = path.join(accountStorageDir, `.clean-${retiredHash}`);
    await writeFile(journal, JSON.stringify({ generation, owner: retiredOwner, store_id: null }));

    await retryRetiredAccountCleanup(coreDir, userDataDir);

    await expect(access(aliceFiles.partPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(access(aliceFiles.metaPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(access(bobFiles.partPath)).resolves.toBeUndefined();
    await expect(access(bobFiles.metaPath)).resolves.toBeUndefined();
    await expect(access(permV1)).resolves.toBeUndefined();
    await expect(access(permV2)).resolves.toBeUndefined();
    await expect(access(receipt)).resolves.toBeUndefined();
    expect(await readFile(stamp, "utf8")).toBe(generation);

    const remainingIndex = JSON.parse(await readFile(resumableIndexPath, "utf8")) as Record<
      string,
      unknown
    >;
    expect(remainingIndex[aliceResumeKey]).toBeUndefined();
    expect(remainingIndex[bobResumeKey]).toEqual({
      clientId: activeOwner,
      filename: "bob.mp4",
      mediaKey: bobMediaKey,
    });
  });

  it("purges decrypted .part/.meta.json during legacy .logout-<hash> cleanup", async () => {
    const caseDir = path.join(rootDir, "legacy-logout");
    const coreDir = path.join(caseDir, "core");
    const userDataDir = path.join(caseDir, "profile");
    const stagingDir = path.join(userDataDir, "download-staging");
    await mkdir(coreDir, { recursive: true });
    await mkdir(userDataDir, { recursive: true });
    getPath.mockReturnValue(userDataDir);

    const legacyOwner = "legacy-user";
    const legacyHash = sha256Hex(legacyOwner);
    const legacyKey = mediaDownloadResumeKey(makeMediaKey(legacyOwner, "legacy-e2ee"));
    const otherKey = mediaDownloadResumeKey(makeMediaKey("stay-user", "other-e2ee"));

    const legacyFiles = await writeResumablePair(stagingDir, legacyOwner, legacyKey);
    const otherFiles = await writeResumablePair(stagingDir, "stay-user", otherKey);
    await writeFile(path.join(coreDir, `.logout-${legacyHash}`), "");

    await retryRetiredAccountCleanup(coreDir, userDataDir, { includeLegacy: true });

    await expect(access(legacyFiles.partPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(access(legacyFiles.metaPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(access(otherFiles.partPath)).resolves.toBeUndefined();
    await expect(access(otherFiles.metaPath)).resolves.toBeUndefined();
  });

  it("refuses to stamp .clean-<hash> when direct staging purge fails on an invalid symlinked staging directory", async () => {
    const caseDir = path.join(rootDir, "staging-symlink-fail");
    const coreDir = path.join(caseDir, "core");
    const userDataDir = path.join(caseDir, "profile");
    const realTargetDir = path.join(caseDir, "outside-dir");
    const stagingLink = path.join(userDataDir, "download-staging");
    const accountStorageDir = path.join(userDataDir, "account-storage");
    await mkdir(coreDir, { recursive: true });
    await mkdir(accountStorageDir, { recursive: true });
    await mkdir(realTargetDir, { recursive: true });
    await symlink(realTargetDir, stagingLink);
    getPath.mockReturnValue(userDataDir);

    const owner = "blocked-cleanup-user";
    const hash = sha256Hex(owner);
    const generation = "22222222-2222-4222-8222-222222222222";
    const journal = path.join(coreDir, `.retirement-${hash}`);
    const receipt = path.join(coreDir, `.desktop-clean-${hash}-${generation}`);
    const stamp = path.join(accountStorageDir, `.clean-${hash}`);
    await writeFile(journal, JSON.stringify({ generation, owner, store_id: null }));

    await expect(
      retryRetiredAccountCleanup(coreDir, userDataDir, { clientId: owner }),
    ).rejects.toThrow("Invalid download staging directory");

    await expect(access(stamp)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(access(receipt)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
