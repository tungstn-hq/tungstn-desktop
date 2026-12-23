// Synthetic, non-private fixtures. Run from the workspace root after pnpm install.
import sharp from "sharp";
import { mkdir, writeFile, readFile, copyFile, unlink } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { crc32, deflateSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { generateExtensionFixtures } from "./generate-image-upload-extension-fixtures.mjs";

const destination = fileURLToPath(new URL("../../crates/tungstn-image-upload/tests/fixtures/", import.meta.url));
await mkdir(destination, { recursive: true });
const pixels = Buffer.alloc(24 * 16 * 4);
for (let y = 0; y < 16; y++) for (let x = 0; x < 24; x++) {
  const at = (y * 24 + x) * 4;
  pixels.set([x * 10, y * 15, (x + y) * 6, x % 2 ? 128 : 255], at);
}
const source = () => sharp(pixels, { raw: { width: 24, height: 16, channels: 4 } });
const metadata = (image) => image.withMetadata({ orientation: 6 }).withExifMerge({
  IFD0: { Artist: "PRIVATE-AUTHOR", Make: "PRIVATE-CAMERA", Model: "PRIVATE-MODEL", DateTime: "2026:01:02 03:04:05" },
  IFD2: { BodySerialNumber: "PRIVATE-SERIAL", UserComment: "PRIVATE-COMMENT" },
  IFD3: { GPSLatitudeRef: "N", GPSLatitude: "52/1 1/1 1/1", GPSLongitudeRef: "E", GPSLongitude: "4/1 1/1 1/1" },
}).withXmp('<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/" dc:creator="PRIVATE-XMP"/></rdf:RDF></x:xmpmeta>');
for (const format of ["jpeg", "png", "webp", "tiff"]) {
  await metadata(source()).toFormat(format).toFile(`${destination}private.${format}`);
  await source().toFormat(format).toFile(`${destination}plain.${format}`);
}
await metadata(source()).jpeg({ progressive: true }).toFile(`${destination}progressive.jpeg`);
const progressiveJpeg = await readFile(`${destination}progressive.jpeg`);
const adobeHeader = Buffer.from([65, 100, 111, 98, 101, 0, 100, 192, 0, 0, 0, 1]);
const adobeData = Buffer.concat([adobeHeader, Buffer.from("PRIVATE-ADOBE-EXTRA")]);
const adobeMarker = Buffer.alloc(4); adobeMarker[0] = 0xff; adobeMarker[1] = 0xee;
adobeMarker.writeUInt16BE(adobeData.length + 2, 2);
await writeFile(`${destination}adobe-extended.jpeg`, Buffer.concat([progressiveJpeg.subarray(0, 2), adobeMarker, adobeData, progressiveJpeg.subarray(2)]));
await metadata(source().toColourspace("cmyk")).jpeg().toFile(`${destination}cmyk.jpeg`);
await metadata(source()).webp({ lossless: true }).toFile(`${destination}lossless.webp`);
await source().png({ palette: true }).toFile(`${destination}indexed.png`);
await source().toColourspace("rgb16").png().toFile(`${destination}16bit.png`);
await source().gif().toFile(`${destination}plain.gif`);
// Two frames exercise ANIM/ANMF, duration, alpha and loop preservation.
const animated = sharp(Buffer.concat([pixels, Buffer.from(pixels).reverse()]), { raw: { width: 24, height: 32, channels: 4, pageHeight: 16 } });
await metadata(animated).webp({ loop: 3, delay: [80, 120] }).toFile(`${destination}animated.webp`);

function chunk(kind, data) {
  const output = Buffer.alloc(data.length + 12);
  output.writeUInt32BE(data.length, 0);
  output.write(kind, 4);
  output.set(data, 8);
  output.writeUInt32BE(crc32(output.subarray(4, -4)), output.length - 4);
  return output;
}
function chunks(png) {
  const chunks = [];
  for (let at = 8; at < png.length;) {
    const end = at + png.readUInt32BE(at) + 12;
    chunks.push(png.subarray(at, end));
    at = end;
  }
  return chunks;
}
const png = await readFile(`${destination}private.png`);
const parts = chunks(png);
// Synthetic opaque C2PA/JUMBF payload: removal must not depend on parsing or
// trusting its assertions/signature. Real user images are never checked in.
const plainPng = await readFile(`${destination}plain.png`);
const manifest = Buffer.from("PRIVATE-C2PA-CONTENT-CREDENTIALS");
const jumbf = Buffer.alloc(manifest.length + 8);
jumbf.writeUInt32BE(jumbf.length); jumbf.write("jumb", 4); jumbf.set(manifest, 8);
await writeFile(`${destination}content-credentials.png`, Buffer.concat([plainPng.subarray(0, 33), chunk("caBX", jumbf), plainPng.subarray(33)]));
const text = [chunk("tEXt", Buffer.from("Author\0PRIVATE-PNG-TEXT")), chunk("zTXt", Buffer.concat([Buffer.from("Comment\0\0"), deflateSync("PRIVATE-PNG-COMPRESSED")])), chunk("iTXt", Buffer.from("Description\0\0\0\0\0PRIVATE-PNG-INTERNATIONAL")), chunk("tIME", Buffer.from([7, 234, 1, 2, 3, 4, 5]))];
await writeFile(`${destination}private.png`, Buffer.concat([png.subarray(0, 8), ...parts.slice(0, -1), ...text, parts.at(-1)]));
const animation = Buffer.alloc(8);
animation.writeUInt32BE(2, 0); animation.writeUInt32BE(3, 4);
const frame = (sequence) => {
  const data = Buffer.alloc(26);
  data.writeUInt32BE(sequence, 0); data.writeUInt32BE(24, 4); data.writeUInt32BE(16, 8);
  data.writeUInt16BE(1, 20); data.writeUInt16BE(10, 22);
  return chunk("fcTL", data);
};
const idat = parts.filter((part) => part.toString("ascii", 4, 8) === "IDAT");
const compressed = Buffer.concat(idat.map((part) => part.subarray(8, -4)));
const sequence = Buffer.alloc(4); sequence.writeUInt32BE(2);
await writeFile(`${destination}animated.png`, Buffer.concat([png.subarray(0, 8), parts[0], chunk("acTL", animation), ...parts.slice(1).filter((part) => !["IDAT", "IEND"].includes(part.toString("ascii", 4, 8))), frame(0), ...idat, frame(1), chunk("fdAT", Buffer.concat([sequence, compressed])), ...text, chunk("IEND", Buffer.alloc(0))]));

const engine = fileURLToPath(new URL(`../../target/debug/image-tools/bin/${process.platform === "win32" ? "exiv2.exe" : "exiv2"}`, import.meta.url));
const exiv = (args) => {
  const result = spawnSync(engine, args, { encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr || "Fixture metadata generation failed");
};
exiv(["-M", "set Iptc.Application2.Byline String PRIVATE-IPTC", "-M", "set Exif.Photo.MakerNote Undefined 80 82 73 86 65 84 69", "-c", "PRIVATE-JPEG-COMMENT", `${destination}private.jpeg`]);
await copyFile(`${destination}plain.jpeg`, `${destination}private-thumb.jpg`);
exiv(["-it", "insert", `${destination}private.jpeg`]);
await unlink(`${destination}private-thumb.jpg`);
for (const format of ["jpeg", "png", "webp"]) {
  const file = `${destination}outside-exif.${format}`;
  await copyFile(`${destination}private.${format}`, file);
  exiv(["-de", "delete", file]);
}
for (const format of ["jpeg", "png", "webp"]) for (let orientation = 1; orientation <= 8; orientation++) {
  const file = `${destination}orientation-${orientation}.${format}`;
  await copyFile(`${destination}private.${format}`, file);
  exiv(["-M", `set Exif.Image.Orientation Short ${orientation}`, file]);
}
await generateExtensionFixtures();
const legacy = spawnSync(process.env.PYTHON ?? "python3", [fileURLToPath(new URL("./generate-image-upload-legacy-fixtures.py", import.meta.url))], { stdio: "inherit" });
if (legacy.error || legacy.status !== 0) throw new Error("Legacy fixture generation requires Pillow, libtiff tools and vips");
await writeFile(`${destination}README.txt`, `Synthetic image fixtures; no user photos. Licensed under the repository license.
Regenerate from the repository root with:
  node desktop/scripts/generate-image-upload-fixtures.mjs
Requires desktop pnpm dependencies, staged Exiv2, Python/Pillow, tiffcp and vips.
ICC profiles come from Sharp/libvips. Most images are 24x16; BMP is 23x16 to
exercise row padding, and the TIFF SubIFD pyramid starts at 128x128.

content-credentials.* and TIFF C2PA fields contain synthetic opaque payloads,
not signed credentials. JPEG includes single/multipart APP11 JUMBF; WebP includes
static/animated RIFF C2PA. PNG uses caBX. adobe-extended.jpeg has a standard Adobe
color header plus extra synthetic metadata in a progressive JPEG.
arot-restarts.jpeg includes an APP10 index of the scan's restart markers.
hdr-*, color-p3, histogram and suggested-palettes exercise retained PNG display
chunks: cICP, mDCV, cLLI, hIST and multiple sPLT palettes (8/16-bit entries).
TIFF covers both byte orders, all eight orientations, pages/SubIFDs, strips/tiles,
separate planes, alpha/CMYK/palette/16-bit and uncompressed/LZW/Deflate/PackBits/
CCITT/JPEG payloads. Private fields include root/EXIF/GPS, XMP/IPTC/Photoshop/C2PA
and unreferenced trailer data. BMP covers CORE/INFO/V2/V3/V4/V5 headers, 1/4/8/16/
24/32-bit pixels, top-down rows, bitfields/alpha, RLE4/8 and relocated embedded ICC.

Qualify removal, encoded payloads, pixels, alpha, color, animation and every TIFF
image/page with node desktop/scripts/qualify-image-uploads.mjs. Sharp and Pillow
are independent test decoders; neither is added to the sanitation runtime.
`);
