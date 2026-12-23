// Synthetic container extensions; no signed credentials or user images.
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { crc32 } from "node:zlib";
import { fileURLToPath } from "node:url";

const directory = fileURLToPath(new URL("../../crates/tungstn-image-upload/tests/fixtures/", import.meta.url));
function box(kind, data) {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(data.length + 8); header.write(kind, 4);
  return Buffer.concat([header, data]);
}
function pngChunk(kind, data) {
  const result = Buffer.alloc(data.length + 12);
  result.writeUInt32BE(data.length); result.write(kind, 4); result.set(data, 8);
  result.writeUInt32BE(crc32(result.subarray(4, -4)), result.length - 4);
  return result;
}
function pngChunks(bytes) {
  const parts = [];
  for (let at = 8; at < bytes.length;) {
    const end = at + 12 + bytes.readUInt32BE(at);
    parts.push(bytes.subarray(at, end)); at = end;
  }
  return parts;
}
function manifest(size) {
  const uuid = Buffer.from("6332706100110010800000aa00389b71", "hex");
  const description = box("jumd", Buffer.concat([uuid, Buffer.from([3]), Buffer.from("c2pa\0")]));
  return box("jumb", Buffer.concat([description, box("free", Buffer.from("PRIVATE-C2PA-".repeat(size)))]));
}
function jpegPackets(store) {
  const segments = [];
  const header = store.subarray(0, 8);
  for (let at = 8, sequence = 1; at < store.length; sequence++) {
    const end = Math.min(store.length, at + 60_000);
    const packet = Buffer.alloc(12);
    packet.set([0xff, 0xeb]);
    packet.writeUInt16BE(2 + 8 + header.length + end - at, 2);
    packet.write("JP", 4); packet.writeUInt16BE(0x211, 6); packet.writeUInt32BE(sequence, 8);
    segments.push(packet, header, store.subarray(at, end)); at = end;
  }
  return Buffer.concat(segments);
}
function riffChunk(kind, data) {
  const chunk = Buffer.alloc(8 + data.length + (data.length & 1));
  chunk.write(kind); chunk.writeUInt32LE(data.length, 4); chunk.set(data, 8);
  return chunk;
}

async function generateArotJpeg() {
  const path = directory + "arot-restarts.jpeg";
  execFileSync("vips", ["resize", directory + "private.jpeg", path + "[restart-interval=1]", "3"]);
  const jpeg = await readFile(path);
  const sos = jpeg.lastIndexOf(Buffer.from([0xff, 0xda]));
  const scan = sos + 2 + jpeg.readUInt16BE(sos + 2);
  const offsets = [];
  for (let at = scan; at + 1 < jpeg.length; at++) {
    if (jpeg[at] === 0xff && jpeg[at + 1] >= 0xd0 && jpeg[at + 1] <= 0xd7) offsets.push(at - scan);
  }
  if (offsets.length < 9) throw new Error("Expected a full restart-marker cycle");
  // Six signature bytes, a big-endian count, little-endian offsets and six zero bytes.
  const marker = Buffer.alloc(4 + 10 + offsets.length * 4 + 6);
  marker.set([0xff, 0xea]);
  marker.writeUInt16BE(marker.length - 2, 2);
  marker.write("AROT", 4);
  marker.writeUInt32BE(offsets.length, 10);
  offsets.forEach((offset, index) => marker.writeUInt32LE(offset, 14 + index * 4));
  await writeFile(path, Buffer.concat([jpeg.subarray(0, 2), marker, jpeg.subarray(2)]));
}

export async function generateExtensionFixtures() {
  await generateArotJpeg();
  for (const [name, original, size] of [
    ["content-credentials.jpeg", "private.jpeg", 2],
    ["content-credentials-multipart.jpeg", "progressive.jpeg", 9000],
  ]) {
    const source = await readFile(directory + original);
    await writeFile(directory + name, Buffer.concat([source.subarray(0, 2), jpegPackets(manifest(size)), source.subarray(2)]));
  }
  for (const [name, original] of [
    ["content-credentials.webp", "private.webp"],
    ["content-credentials-animated.webp", "animated.webp"],
  ]) {
    const source = await readFile(directory + original);
    const result = Buffer.concat([source, riffChunk("C2PA", manifest(3))]);
    result.writeUInt32LE(result.length - 8, 4);
    await writeFile(directory + name, result);
  }
  const mdcv = Buffer.alloc(24);
  [35400, 14600, 8500, 39850, 6550, 2300, 15635, 16450].forEach((n, i) => mdcv.writeUInt16BE(n, i * 2));
  mdcv.writeUInt32BE(10_000_000, 16); mdcv.writeUInt32BE(50, 20);
  const clli = Buffer.alloc(8); clli.writeUInt32BE(10_000_000); clli.writeUInt32BE(4_000_000, 4);
  for (const [name, original, primaries, transfer, hdr] of [
    ["hdr-pq.png", "16bit.png", 9, 16, true],
    ["hdr-hlg.png", "16bit.png", 9, 18, true],
    ["color-p3.png", "private.png", 12, 13, false],
    ["hdr-animated.png", "animated.png", 9, 16, true],
  ]) {
    const source = await readFile(directory + original);
    const extension = [pngChunk("cICP", Buffer.from([primaries, transfer, 0, 1]))];
    if (hdr) extension.push(pngChunk("mDCV", mdcv), pngChunk("cLLI", clli));
    extension.push(pngChunk("tEXt", Buffer.from("Author\0PRIVATE-HDR-AUTHOR")));
    await writeFile(directory + name, Buffer.concat([source.subarray(0, 33), ...extension, source.subarray(33)]));
  }
  const indexed = await readFile(directory + "indexed.png");
  const histogram = [];
  for (const chunk of pngChunks(indexed)) {
    histogram.push(chunk);
    if (chunk.toString("ascii", 4, 8) === "PLTE") {
      const frequencies = Buffer.alloc((chunk.length - 12) / 3 * 2);
      for (let at = 0; at < frequencies.length; at += 2) frequencies.writeUInt16BE(1, at);
      histogram.push(pngChunk("hIST", frequencies));
    }
  }
  await writeFile(directory + "histogram.png", Buffer.concat([indexed.subarray(0, 8), ...histogram]));
  const plain = await readFile(directory + "plain.png");
  const palette8 = Buffer.from([255, 0, 0, 255, 0, 10, 0, 255, 0, 128, 0, 5]);
  const palette16 = Buffer.alloc(20);
  [65535, 0, 0, 65535, 10, 0, 65535, 0, 32768, 5].forEach((n, i) => palette16.writeUInt16BE(n, i * 2));
  await writeFile(directory + "suggested-palettes.png", Buffer.concat([
    plain.subarray(0, 33),
    pngChunk("sPLT", Buffer.concat([Buffer.from("Palette 8\0\x08"), palette8])),
    pngChunk("sPLT", Buffer.concat([Buffer.from("Palette 16\0\x10"), palette16])),
    pngChunk("tEXt", Buffer.from("Author\0PRIVATE-PALETTE-AUTHOR")),
    plain.subarray(33),
  ]));
}
