import { describe, expect, it } from "vitest";
import {
  mediaBufferResponse,
  mediaResponse,
  sniffAudioContentType,
  sniffMediaContentType,
} from "./media-protocol-utils";

function makeFtypBox(
  majorBrand: string,
  compatibleBrands: string[] = [],
  options?: { boxSize?: number; minorVersion?: Buffer; trailing?: Buffer },
): Buffer {
  const minorVersion = options?.minorVersion ?? Buffer.alloc(4);
  const compat = Buffer.concat(compatibleBrands.map((brand) => Buffer.from(brand, "latin1")));
  const declaredSize = options?.boxSize ?? (16 + compat.length);
  const header = Buffer.alloc(8);
  header.writeUInt32BE(declaredSize, 0);
  header.write("ftyp", 4, "latin1");
  return Buffer.concat([
    header,
    Buffer.from(majorBrand, "latin1"),
    minorVersion,
    compat,
    options?.trailing ?? Buffer.alloc(0),
  ]);
}

function makeId3Header(
  majorVersion = 0x03,
  sizeBytes: [number, number, number, number] = [0x00, 0x00, 0x01, 0x20],
  revision = 0x00,
): Buffer {
  return Buffer.from([
    0x49, 0x44, 0x33,
    majorVersion, revision, 0x00,
    ...sizeBytes,
  ]);
}

describe("sniffAudioContentType", () => {
  it("recognizes all 6 allowlisted audio container families", () => {
    expect(sniffAudioContentType(Buffer.from("OggS\x00\x02\x00\x00", "latin1"))).toBe("audio/ogg");
    expect(sniffAudioContentType(makeId3Header(0x03))).toBe("audio/mpeg");
    expect(sniffAudioContentType(makeId3Header(0x04, [0x7f, 0x7f, 0x7f, 0x7f]))).toBe("audio/mpeg");
    expect(sniffAudioContentType(Buffer.from([0xff, 0xfb, 0x90, 0x00]))).toBe("audio/mpeg");
    expect(sniffAudioContentType(Buffer.from([0xff, 0xf3, 0x48, 0x00]))).toBe("audio/mpeg");
    expect(sniffAudioContentType(Buffer.from([0xff, 0xe3, 0x18, 0x00]))).toBe("audio/mpeg");
    expect(sniffAudioContentType(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42]))).toBe("audio/webm");
    expect(sniffAudioContentType(Buffer.from("RIFFxxxxWAVEfmt ", "latin1"))).toBe("audio/wav");
    expect(sniffAudioContentType(Buffer.from("fLaC\x00\x00\x00\x22", "latin1"))).toBe("audio/flac");
    expect(sniffAudioContentType(makeFtypBox("isom", ["iso2", "mp41"]))).toBe("audio/mp4");
    expect(sniffAudioContentType(makeFtypBox("mp42", ["isom"]))).toBe("audio/mp4");
    expect(sniffAudioContentType(makeFtypBox("M4A ", ["M4A ", "mp42", "isom"]))).toBe("audio/mp4");
  });

  it.each([
    "M4A ",
    "M4B ",
    "M4P ",
    "mp41",
    "mp42",
    "isom",
    "iso2",
    "iso5",
    "iso6",
    "dash",
    "qt  ",
    "3gp4",
    "3gp5",
    "3gp6",
    "f4a ",
    "mmp4",
  ])("accepts allowlisted MP4/M4A brand %j as major or compatible brand", (brand) => {
    expect(sniffAudioContentType(makeFtypBox(brand))).toBe("audio/mp4");
    expect(sniffAudioContentType(makeFtypBox("unkn", ["foo ", brand]))).toBe("audio/mp4");
  });

  it("respects MP4 ftyp box boundaries, alignment, truncation, max size, and ignores minor version bytes", () => {
    expect(sniffAudioContentType(Buffer.from("\x00\x00\x00\x0cftypM4A ", "latin1"))).toBe("audio/mp4");
    expect(
      sniffAudioContentType(makeFtypBox("M4A ", [], { boxSize: 4096, trailing: Buffer.alloc(4096 - 16) })),
    ).toBe("audio/mp4");
    // Truncated ftyp boxes where declared boxSize exceeds bytes.length must be rejected.
    expect(sniffAudioContentType(makeFtypBox("M4A ", [], { boxSize: 20 }))).toBeNull();
    expect(sniffAudioContentType(makeFtypBox("M4A ", [], { boxSize: 4096 }))).toBeNull();
    expect(sniffMediaContentType(makeFtypBox("avif", [], { boxSize: 20 }))).toBe("application/octet-stream");
    expect(
      sniffAudioContentType(makeFtypBox("unkn", [], { minorVersion: Buffer.from("M4A ", "latin1") })),
    ).toBeNull();
    expect(
      sniffAudioContentType(makeFtypBox("unkn", [], {
        boxSize: 16,
        trailing: Buffer.from("M4A isom", "latin1"),
      })),
    ).toBeNull();
    expect(sniffAudioContentType(makeFtypBox("isom", [], { boxSize: 11 }))).toBeNull();
    expect(sniffAudioContentType(makeFtypBox("M4A ", [], { boxSize: 0 }))).toBeNull();
    expect(sniffAudioContentType(makeFtypBox("isom", [], { boxSize: 13 }))).toBeNull();
    expect(
      sniffAudioContentType(makeFtypBox("unkn", [], {
        boxSize: 8192,
        trailing: Buffer.from("isom", "latin1"),
      })),
    ).toBeNull();
    expect(sniffAudioContentType(makeFtypBox("isom", [], { boxSize: 4100 }))).toBeNull();
  });

  it("rejects HTML, SVG, XML, and script/whitespace/comment ftyp polyglots", () => {
    expect(sniffAudioContentType(Buffer.from("<!doctype html><html></html>"))).toBeNull();
    expect(sniffAudioContentType(Buffer.from("<html><body>nope</body></html>"))).toBeNull();
    expect(sniffAudioContentType(Buffer.from("<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>"))).toBeNull();
    expect(sniffAudioContentType(Buffer.from("   \t\r\n<svg></svg>"))).toBeNull();
    expect(sniffAudioContentType(Buffer.from(`${" ".repeat(300)}<svg></svg>`))).toBeNull();
    expect(sniffAudioContentType(Buffer.from("\ufeff  <svg></svg>", "utf8"))).toBeNull();
    expect(sniffAudioContentType(Buffer.from("   <ftypM4A ", "latin1"))).toBeNull();
    expect(sniffAudioContentType(Buffer.from("<!--ftypavif-->", "latin1"))).toBeNull();
    expect(sniffAudioContentType(Buffer.from("/*  ftypM4A */<script>alert(1)</script>", "latin1"))).toBeNull();
    expect(sniffAudioContentType(Buffer.from("    ftypM4A ", "latin1"))).toBeNull();
  });

  it("rejects image formats including WebP, AVIF, HEIC/HEIF, JP2, and MIAF in major or compatible brands", () => {
    expect(sniffAudioContentType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBeNull();
    expect(sniffAudioContentType(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]))).toBeNull();
    expect(sniffAudioContentType(Buffer.from("GIF87a\x01\x00\x01\x00", "latin1"))).toBeNull();
    expect(sniffAudioContentType(Buffer.from("GIF89a\x01\x00\x01\x00", "latin1"))).toBeNull();
    expect(sniffAudioContentType(Buffer.from("RIFFxxxxWEBP", "latin1"))).toBeNull();

    for (const imageBrand of ["avif", "avis", "heic", "heix", "hevc", "hevx", "mif1", "msf1", "jp2 ", "miaf"]) {
      expect(sniffAudioContentType(makeFtypBox(imageBrand, ["isom", "mp41"]))).toBeNull();
      expect(sniffAudioContentType(makeFtypBox("isom", ["isom", imageBrand]))).toBeNull();
    }

    expect(sniffAudioContentType(makeFtypBox("unkn", ["avif", "M4A "]))).toBeNull();
    expect(sniffAudioContentType(makeFtypBox("unkn", ["M4A ", "avif"]))).toBeNull();
    expect(sniffAudioContentType(makeFtypBox("miaf", ["isom"]))).toBeNull();
  });

  it("rejects invalid MPEG sync, UTF-16LE BOM, malformed ID3, truncated headers, empty, and garbage bytes", () => {
    expect(sniffAudioContentType(Buffer.from([0xff, 0xfe, 0x20, 0x00]))).toBeNull();
    expect(sniffAudioContentType(Buffer.from([0xff, 0xff, 0xff, 0xff]))).toBeNull();
    expect(sniffAudioContentType(Buffer.from([0xff, 0xeb, 0x90, 0x00]))).toBeNull();
    expect(sniffAudioContentType(Buffer.from([0xff, 0xf9, 0x90, 0x00]))).toBeNull();
    expect(sniffAudioContentType(Buffer.from([0xff, 0xfb, 0x00, 0x00]))).toBeNull();
    expect(sniffAudioContentType(Buffer.from([0xff, 0xfb, 0xf0, 0x00]))).toBeNull();
    expect(sniffAudioContentType(Buffer.from([0xff, 0xfb, 0x9c, 0x00]))).toBeNull();

    expect(sniffAudioContentType(makeId3Header(0xff))).toBeNull();
    expect(sniffAudioContentType(makeId3Header(0x03, [0x00, 0x00, 0x01, 0x20], 0xff))).toBeNull();
    expect(sniffAudioContentType(makeId3Header(0x03, [0x80, 0x00, 0x00, 0x00]))).toBeNull();
    expect(sniffAudioContentType(makeId3Header(0x03, [0x00, 0x80, 0x00, 0x00]))).toBeNull();
    expect(sniffAudioContentType(makeId3Header(0x03, [0x00, 0x00, 0x80, 0x00]))).toBeNull();
    expect(sniffAudioContentType(makeId3Header(0x03, [0x00, 0x00, 0x00, 0x80]))).toBeNull();

    expect(sniffAudioContentType(Buffer.from("RIFFxxxxWAV", "latin1"))).toBeNull();
    expect(sniffAudioContentType(Buffer.from("ID3\x03\x00\x00\x00\x00\x00", "latin1"))).toBeNull();
    expect(sniffAudioContentType(Buffer.from([0xff, 0xfb, 0x90]))).toBeNull();
    expect(sniffAudioContentType(Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34]))).toBeNull();
    expect(sniffAudioContentType(Buffer.from("Ogg", "latin1"))).toBeNull();
    expect(sniffAudioContentType(Buffer.from("fLa", "latin1"))).toBeNull();
    expect(sniffAudioContentType(Buffer.from([0x1a, 0x45, 0xdf]))).toBeNull();
    expect(sniffAudioContentType(Buffer.alloc(0))).toBeNull();
    expect(sniffAudioContentType(Buffer.from([0x12, 0x34, 0x56, 0x78, 0x9a, 0xbc, 0xde, 0xf0]))).toBeNull();
  });
});

describe("sniffMediaContentType", () => {
  it("recognizes alpha-capable image formats from bytes", () => {
    expect(sniffMediaContentType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe("image/png");
    expect(sniffMediaContentType(Buffer.from("RIFFxxxxWEBP", "ascii"))).toBe("image/webp");
    expect(sniffMediaContentType(makeFtypBox("avif"))).toBe("image/avif");
    expect(sniffMediaContentType(makeFtypBox("avis"))).toBe("image/avif");
  });

  it("recognizes all 6 audio container families and ignores lying fallback MIME types", () => {
    expect(sniffMediaContentType(Buffer.from("OggS\x00\x02", "latin1"), "image/png")).toBe("audio/ogg");
    expect(sniffMediaContentType(makeId3Header(0x03), "image/jpeg")).toBe("audio/mpeg");
    expect(sniffMediaContentType(Buffer.from([0xff, 0xfb, 0x90, 0x00]), "text/plain")).toBe("audio/mpeg");
    expect(sniffMediaContentType(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), "image/gif")).toBe("audio/webm");
    expect(sniffMediaContentType(Buffer.from("RIFFxxxxWAVE", "latin1"), "image/webp")).toBe("audio/wav");
    expect(sniffMediaContentType(Buffer.from("fLaC", "latin1"), "text/html")).toBe("audio/flac");
    expect(sniffMediaContentType(makeFtypBox("M4A "), "image/avif")).toBe("audio/mp4");
    expect(sniffMediaContentType(makeFtypBox("isom"), "image/png")).toBe("audio/mp4");
    expect(sniffMediaContentType(makeFtypBox("mp42"), "application/octet-stream")).toBe("audio/mp4");
  });

  it("keeps image containers as images and markup as inert even with lying audio fallbacks", () => {
    expect(sniffMediaContentType(Buffer.from("RIFFxxxxWEBP", "ascii"), "audio/wav")).toBe("image/webp");
    expect(sniffMediaContentType(makeFtypBox("avif", ["isom"]), "audio/mp4")).toBe("image/avif");
    expect(sniffMediaContentType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), "audio/ogg")).toBe("image/png");
    expect(sniffMediaContentType(Buffer.from("<!doctype html><html></html>"), "audio/mpeg")).toBe("application/octet-stream");
    expect(sniffMediaContentType(Buffer.from("   \n<svg></svg>"), "audio/ogg")).toBe("application/octet-stream");
    expect(sniffMediaContentType(Buffer.from(`${" ".repeat(300)}<svg></svg>`), "audio/ogg")).toBe("application/octet-stream");
    expect(sniffMediaContentType(Buffer.from("   <ftypM4A ", "latin1"), "audio/mp4")).toBe("application/octet-stream");
    expect(sniffMediaContentType(Buffer.from("<!--ftypavif-->", "latin1"), "image/avif")).toBe("application/octet-stream");
    expect(sniffMediaContentType(Buffer.from("<!--ftypavif-->", "latin1"), "audio/mp4")).toBe("application/octet-stream");
    expect(sniffMediaContentType(Buffer.from("/*  ftypM4A */<script>alert(1)</script>", "latin1"))).toBe("application/octet-stream");
    expect(sniffMediaContentType(makeFtypBox("heic"))).toBe("application/octet-stream");
    expect(sniffMediaContentType(makeFtypBox("isom", ["avif"]))).toBe("application/octet-stream");
  });

  it("falls back to a valid supplied content type", () => {
    expect(sniffMediaContentType(Buffer.from([1, 2, 3]), "Image/JPEG; charset=binary")).toBe("image/jpeg");
    expect(sniffMediaContentType(Buffer.from([1, 2, 3]), "not a mime")).toBe("application/octet-stream");
  });

  it("preserves compatible video/* MIME fallbacks for MP4, WebM, and Ogg containers without trusting unsafe or mismatched fallbacks", () => {
    const mp4Isom = makeFtypBox("isom", ["iso2", "mp41"]);
    const mp4Qt = makeFtypBox("qt  ");
    const webmBytes = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42]);
    const oggBytes = Buffer.from("OggS\x00\x02\x00\x00", "latin1");
    const mp3Bytes = makeId3Header(0x03);
    const wavBytes = Buffer.from("RIFFxxxxWAVEfmt ", "latin1");
    const flacBytes = Buffer.from("fLaC\x00\x00\x00\x22", "latin1");

    // Compatible video containers are preserved.
    expect(sniffMediaContentType(mp4Isom, "video/mp4")).toBe("video/mp4");
    expect(sniffMediaContentType(mp4Isom, "Video/MP4; codecs=avc1")).toBe("video/mp4");
    expect(sniffMediaContentType(mp4Qt, "video/quicktime")).toBe("video/quicktime");
    expect(sniffMediaContentType(webmBytes, "video/webm")).toBe("video/webm");
    expect(sniffMediaContentType(webmBytes, "video/webm; codecs=vp9,opus")).toBe("video/webm");
    expect(sniffMediaContentType(oggBytes, "video/ogg")).toBe("video/ogg");

    // Mismatched, audio-only, unsafe, or absent fallbacks remain audio/*.
    expect(sniffMediaContentType(mp4Isom, "video/webm")).toBe("audio/mp4");
    expect(sniffMediaContentType(mp4Isom, "video/ogg")).toBe("audio/mp4");
    expect(sniffMediaContentType(mp4Isom, "text/html")).toBe("audio/mp4");
    expect(sniffMediaContentType(mp4Isom, "image/svg+xml")).toBe("audio/mp4");
    expect(sniffMediaContentType(mp4Isom, "audio/mp4")).toBe("audio/mp4");
    expect(sniffMediaContentType(mp4Isom, null)).toBe("audio/mp4");

    expect(sniffMediaContentType(webmBytes, "video/mp4")).toBe("audio/webm");
    expect(sniffMediaContentType(webmBytes, "video/quicktime")).toBe("audio/webm");
    expect(sniffMediaContentType(webmBytes, "text/html")).toBe("audio/webm");
    expect(sniffMediaContentType(webmBytes, null)).toBe("audio/webm");

    expect(sniffMediaContentType(oggBytes, "video/mp4")).toBe("audio/ogg");
    expect(sniffMediaContentType(oggBytes, "video/webm")).toBe("audio/ogg");
    expect(sniffMediaContentType(oggBytes, "text/html")).toBe("audio/ogg");
    expect(sniffMediaContentType(oggBytes, null)).toBe("audio/ogg");

    // Audio-only formats never upgrade to video/*.
    expect(sniffMediaContentType(mp3Bytes, "video/mp4")).toBe("audio/mpeg");
    expect(sniffMediaContentType(mp3Bytes, "video/mpeg")).toBe("audio/mpeg");
    expect(sniffMediaContentType(wavBytes, "video/mp4")).toBe("audio/wav");
    expect(sniffMediaContentType(flacBytes, "video/ogg")).toBe("audio/flac");

    // Leading markup and raster images never upgrade to video/*.
    expect(sniffMediaContentType(Buffer.from("<html><body>x</body></html>"), "video/mp4")).toBe(
      "application/octet-stream",
    );
    expect(
      sniffMediaContentType(
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        "video/mp4",
      ),
    ).toBe("image/png");
  });
});

describe("custom media response headers", () => {
  it.each([
    ["text/html", "<html>hello</html>"],
    ["image/svg+xml", "<svg></svg>"],
  ])("forces inert content for %s, including ranges and errors", (hint, text) => {
    const bytes = Buffer.from(text);
    const mime = sniffMediaContentType(bytes, hint);
    for (const response of [
      mediaResponse(bytes, { headers: { "Content-Type": hint } }),
      mediaBufferResponse(bytes, new Request("https://example.org", { headers: { Range: "bytes=0-1" } }), mime, "no-store"),
      mediaResponse("Unavailable", { status: 404 }),
    ]) {
      expect(response.headers.get("Content-Type")).toBe("application/octet-stream");
      expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(response.headers.get("Content-Security-Policy")).toBe("default-src 'none'; sandbox");
      expect(response.headers.get("Cache-Control")).toBe("no-store");
    }
  });
});
