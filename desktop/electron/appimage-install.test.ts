import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { installAppImage } from "./appimage-install";

it.skipIf(process.platform !== "linux")("retains the old executable through corruption and interrupted staging, then replaces the exact path", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tungstn-appimage-"));
  try {
    const old = path.join(dir, "Tungstn-1.0.0.AppImage"), cache = path.join(dir, "cached");
    const bytes = Buffer.from("new complete image");
    const info = { size: bytes.length, sha512: createHash("sha512").update(bytes).digest("base64") };
    await fs.writeFile(old, "old", { mode: 0o755 });
    await fs.writeFile(cache, "bad");
    await expect(installAppImage(cache, old, info)).rejects.toThrow();
    await fs.writeFile(cache, bytes);
    await expect(installAppImage(cache, old, info, () => { throw new Error("session ended"); })).rejects.toThrow();
    expect(await fs.readFile(old, "utf8")).toBe("old");
    expect((await fs.readdir(dir)).sort()).toEqual([path.basename(old), "cached"]);
    await installAppImage(cache, old, info);
    expect(await fs.readFile(old)).toEqual(bytes);
    if (process.platform !== "win32") expect((await fs.stat(old)).mode & 0o111).toBeTruthy();
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
