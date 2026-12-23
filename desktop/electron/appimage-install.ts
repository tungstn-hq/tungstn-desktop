import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream, promises as fs } from "node:fs";
import path from "node:path";

export async function verifyPackage(file: string, expected: { size?: number; sha512: string }): Promise<void> {
  const hash = createHash("sha512");
  let size = 0;
  for await (const bytes of createReadStream(file)) { size += bytes.length; hash.update(bytes); }
  if (size !== expected.size || hash.digest("base64") !== expected.sha512) throw new Error("Update integrity check failed");
}

// Backport the atomic replacement guarantee of electron-builder #10386. The cache can be on another filesystem.
export async function installAppImage(download: string, installed: string, expected: { size?: number; sha512: string },
  checkIntent: () => void = () => {}) {
  const directory = path.dirname(installed);
  const staged = path.join(directory, ".tungstn-update-" + randomUUID());
  try {
    await fs.copyFile(download, staged, constants.COPYFILE_EXCL);
    await verifyPackage(staged, expected);
    const fd = await fs.open(staged, "r+");
    try { await fd.chmod(0o755); await fd.sync(); }
    finally { await fd.close(); }
    checkIntent();
    await fs.rename(staged, installed);
    const dir = await fs.open(directory, "r");
    try { await dir.sync(); } finally { await dir.close(); }
  } finally { await fs.rm(staged, { force: true }); }
}
