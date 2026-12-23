// Independent decoding/color/animation checks after the Rust container/removal gates.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { tiffImages } from "./qualify-tiff-uploads.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const fixtures = path.join(root, "crates/tungstn-image-upload/tests/fixtures");
const output = await mkdtemp(path.join(tmpdir(), "tungstn-image-qualification-"));
const pngDisplayChunks = (bytes) => {
  const chunks = [];
  for (let at = 8; at < bytes.length;) {
    const end = at + 12 + bytes.readUInt32BE(at);
    if (["cICP", "mDCV", "cLLI", "hIST", "sPLT"].includes(bytes.toString("ascii", at + 4, at + 8))) chunks.push(bytes.subarray(at, end));
    at = end;
  }
  return chunks;
};
try {
  const started = performance.now();
  const result = spawnSync("cargo", ["test", "-p", "tungstn-image-upload", "--all-features", "private_fixtures_preserve_rendering_and_remove_metadata", "--locked"], {
    cwd: root, stdio: "inherit", env: { ...process.env, TUNGSTN_IMAGE_QUALIFICATION_OUTPUT: output },
  });
  if (result.status !== 0) throw new Error("Rust image qualification failed");
  const names = await readdir(output);
  for (const name of names) {
    if (name.endsWith(".bmp")) continue; // Pillow supports the qualified BMP header/codec variants.
    const before = await readFile(path.join(fixtures, name));
    const after = await readFile(path.join(output, name));
    if (name.endsWith(".tiff")) {
      const originalPages = tiffImages(before);
      const cleanedPages = tiffImages(after);
      assert.deepEqual(cleanedPages.map(p => p.path), originalPages.map(p => p.path), `${name}: image/page tree`);
      for (let i = 0; i < originalPages.length; i++) {
        const a = originalPages[i], b = cleanedPages[i];
        assert.deepEqual(b.blocks, a.blocks, `${name} ${a.path}: encoded strips/tiles`);
        await compare(`${name} ${a.path}`, a.bytes, b.bytes);
      }
    } else {
      await compare(name, before, after);
    }
  }
  const bmp = spawnSync(process.env.PYTHON ?? "python3", [path.join(root, "desktop/scripts/qualify-bmp-uploads.py"), fixtures, output], { stdio: "inherit" });
  if (bmp.error || bmp.status !== 0) throw new Error("BMP qualification failed (requires test-only Pillow)");
  console.log(`Qualified ${names.length} image fixtures with independent decoding in ${((performance.now() - started) / 1000).toFixed(2)}s.`);
} finally {
  await rm(output, { recursive: true, force: true });
}

async function compare(name, before, after) {
    const options = { animated: true, failOn: "warning" };
    const a = await sharp(before, options).metadata();
    const b = await sharp(after, options).metadata();
    for (const key of ["format", "width", "height", "space", "channels", "depth", "hasAlpha", "orientation", "pages", "pageHeight", "loop", "delay"]) {
      assert.deepEqual(b[key], a[key], `${name}: ${key}`);
    }
    assert.deepEqual(b.icc, a.icc, `${name}: source ICC profile`);
    if (a.format === "png") assert.deepEqual(pngDisplayChunks(after), pngDisplayChunks(before), `${name}: display chunks`);
    assert.equal(b.xmp, undefined, `${name}: XMP removed`);
    assert.equal(b.iptc, undefined, `${name}: IPTC removed`);
    const pixelsBefore = await sharp(before, options).raw({ depth: a.depth }).toBuffer({ resolveWithObject: true });
    const pixelsAfter = await sharp(after, options).raw({ depth: b.depth }).toBuffer({ resolveWithObject: true });
    assert.deepEqual(pixelsAfter.info, pixelsBefore.info, `${name}: decoded image/frame layout`);
    assert.deepEqual(pixelsAfter.data, pixelsBefore.data, `${name}: decoded pixels and alpha`);
}
