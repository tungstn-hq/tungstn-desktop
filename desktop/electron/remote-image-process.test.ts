import sharp from "sharp";
import { describe, expect, it } from "vitest";
import {
  isRemoteImageError,
  MAX_REMOTE_IMAGE_BYTES,
  RemoteImageError,
} from "./remote-image-contract";
import { processRemoteImage } from "./remote-image-process";

describe("processRemoteImage clipboard job", () => {
  it("preserves full original dimensions when converting WebP to lossless PNG for clipboard", async () => {
    const webpBytes = await sharp({
      create: {
        width: 120,
        height: 75,
        channels: 4,
        background: { r: 24, g: 144, b: 255, alpha: 0.5 },
      },
    })
      .webp()
      .toBuffer();

    const output = await processRemoteImage({ kind: "clipboard" }, webpBytes);
    expect(Buffer.isBuffer(output.png)).toBe(true);
    expect(output.animatedFrameOnly).toBe(false);
    const meta = await sharp(output.png).metadata();
    expect(meta.format).toBe("png");
    expect(meta.space).toBe("srgb");
    expect(meta.hasAlpha).toBe(true);
    expect(meta.width).toBe(120);
    expect(meta.height).toBe(75);
  });

  it("returns animatedFrameOnly: true for animated GIF and false for static PNG, static JPEG, and multi-page TIFF", async () => {
    const redFrame = await sharp({
      create: {
        width: 12,
        height: 10,
        channels: 4,
        background: { r: 255, g: 0, b: 0, alpha: 1 },
      },
    })
      .png()
      .toBuffer();
    const blueFrame = await sharp({
      create: {
        width: 12,
        height: 10,
        channels: 4,
        background: { r: 0, g: 0, b: 255, alpha: 1 },
      },
    })
      .png()
      .toBuffer();

    const animatedGif = await sharp([redFrame, blueFrame], {
      join: { animated: true },
    })
      .gif({ delay: [100, 100], keepDuplicateFrames: true })
      .toBuffer();
    const gifResult = await processRemoteImage({ kind: "clipboard" }, animatedGif);
    expect(Buffer.isBuffer(gifResult.png)).toBe(true);
    expect(gifResult.animatedFrameOnly).toBe(true);
    const gifPngMeta = await sharp(gifResult.png).metadata();
    expect(gifPngMeta.format).toBe("png");
    expect(gifPngMeta.width).toBe(12);
    expect(gifPngMeta.height).toBe(10);

    const staticPngResult = await processRemoteImage({ kind: "clipboard" }, redFrame);
    expect(Buffer.isBuffer(staticPngResult.png)).toBe(true);
    expect(staticPngResult.animatedFrameOnly).toBe(false);

    const staticJpeg = await sharp({
      create: {
        width: 16,
        height: 16,
        channels: 3,
        background: { r: 40, g: 120, b: 200 },
      },
    })
      .jpeg()
      .toBuffer();
    const staticJpegResult = await processRemoteImage({ kind: "clipboard" }, staticJpeg);
    expect(Buffer.isBuffer(staticJpegResult.png)).toBe(true);
    expect(staticJpegResult.animatedFrameOnly).toBe(false);

    const multiPageTiff = await sharp([redFrame, blueFrame], {
      join: { animated: true },
    })
      .tiff()
      .toBuffer();
    const multiPageTiffMeta = await sharp(multiPageTiff).metadata();
    expect(multiPageTiffMeta.format).toBe("tiff");
    expect(multiPageTiffMeta.pages).toBeGreaterThan(1);

    const tiffResult = await processRemoteImage({ kind: "clipboard" }, multiPageTiff);
    expect(Buffer.isBuffer(tiffResult.png)).toBe(true);
    expect(tiffResult.animatedFrameOnly).toBe(false);
    const tiffPngMeta = await sharp(tiffResult.png).metadata();
    expect(tiffPngMeta.format).toBe("png");
    expect(tiffPngMeta.width).toBe(12);
    expect(tiffPngMeta.height).toBe(10);
  });

  it("normalizes non-sRGB CMYK clipboard images to sRGB PNG", async () => {
    const cmykJpeg = await sharp({
      create: {
        width: 48,
        height: 32,
        channels: 4,
        background: { r: 40, g: 180, b: 90, alpha: 1 },
      },
    })
      .toColourspace("cmyk")
      .jpeg()
      .toBuffer();
    const inputMeta = await sharp(cmykJpeg).metadata();
    expect(inputMeta.space).toBe("cmyk");

    const output = await processRemoteImage({ kind: "clipboard" }, cmykJpeg);
    expect(Buffer.isBuffer(output.png)).toBe(true);
    expect(output.animatedFrameOnly).toBe(false);
    const outputMeta = await sharp(output.png).metadata();
    expect(outputMeta.format).toBe("png");
    expect(outputMeta.space).toBe("srgb");
    expect(outputMeta.width).toBe(48);
    expect(outputMeta.height).toBe(32);
  });

  it("applies EXIF orientation when preparing JPEG images for clipboard", async () => {
    const jpegBytes = await sharp({
      create: {
        width: 60,
        height: 40,
        channels: 3,
        background: { r: 220, g: 80, b: 40 },
      },
    })
      .withMetadata({ orientation: 6 })
      .jpeg()
      .toBuffer();

    const output = await processRemoteImage({ kind: "clipboard" }, jpegBytes);
    expect(output.animatedFrameOnly).toBe(false);
    const meta = await sharp(output.png).metadata();
    expect(meta.format).toBe("png");
    expect(meta.space).toBe("srgb");
    expect(meta.width).toBe(40);
    expect(meta.height).toBe(60);
  });

  it("classifies clipboard lossless PNG expansion past the output byte limit as clipboard_png_too_large", async () => {
    const width = 128;
    const height = 128;
    const raw = Buffer.alloc(width * height * 3);
    let state = 0x9e37_79b9;
    for (let i = 0; i < raw.length; i += 1) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      raw[i] = (state >>> 24) & 0xff;
    }
    const jpegBytes = await sharp(raw, { raw: { width, height, channels: 3 } })
      .jpeg({ quality: 75 })
      .toBuffer();
    const expectedPngSize = (await sharp(jpegBytes).toColourspace("srgb").png().toBuffer()).length;
    expect(expectedPngSize).toBeGreaterThan(jpegBytes.length);

    let caught: unknown;
    try {
      await processRemoteImage({ kind: "clipboard" }, jpegBytes, {
        maxClipboardOutputBytes: expectedPngSize - 1,
      });
    } catch (error) {
      caught = error;
    }
    expect(isRemoteImageError(caught)).toBe(true);
    expect(caught).toBeInstanceOf(RemoteImageError);
    expect((caught as RemoteImageError).code).toBe("clipboard_png_too_large");
    expect((caught as RemoteImageError).message).toBe(
      "Clipboard image exceeds byte limit when encoded as PNG",
    );
  });

  it("rejects non-image payloads for clipboard with unsupported_image", async () => {
    let caught: unknown;
    try {
      await processRemoteImage({ kind: "clipboard" }, Buffer.from("not an image"));
    } catch (error) {
      caught = error;
    }
    expect(isRemoteImageError(caught)).toBe(true);
    expect((caught as RemoteImageError).code).toBe("unsupported_image");
    expect((caught as RemoteImageError).message).toBe("Unsupported image");
  });

  it("rejects empty or oversized inputs with input_too_large", async () => {
    let emptyErr: unknown;
    try {
      await processRemoteImage({ kind: "clipboard" }, Buffer.alloc(0));
    } catch (error) {
      emptyErr = error;
    }
    expect(isRemoteImageError(emptyErr)).toBe(true);
    expect((emptyErr as RemoteImageError).code).toBe("input_too_large");

    let oversizedErr: unknown;
    try {
      await processRemoteImage({ kind: "animated" }, Buffer.alloc(MAX_REMOTE_IMAGE_BYTES + 1));
    } catch (error) {
      oversizedErr = error;
    }
    expect(isRemoteImageError(oversizedErr)).toBe(true);
    expect((oversizedErr as RemoteImageError).code).toBe("input_too_large");
  });

  it("sanitizes corrupt image decode failures into decode_failed", async () => {
    const corruptPng = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0xff, 0xff, 0xff, 0xff,
    ]);

    let caught: unknown;
    try {
      await processRemoteImage({ kind: "clipboard" }, corruptPng);
    } catch (error) {
      caught = error;
    }
    expect(isRemoteImageError(caught)).toBe(true);
    expect((caught as RemoteImageError).code).toBe("decode_failed");
    expect((caught as RemoteImageError).message).toBe("Image decode failed");
  });

  it("allows classic TIFF only for clipboard jobs and rejects HEIC ftyp headers", async () => {
    const tiffBytes = await sharp({
      create: {
        width: 24,
        height: 16,
        channels: 3,
        background: { r: 64, g: 128, b: 192 },
      },
    })
      .tiff()
      .toBuffer();

    const clipboardResult = await processRemoteImage({ kind: "clipboard" }, tiffBytes);
    expect(Buffer.isBuffer(clipboardResult.png)).toBe(true);
    expect(clipboardResult.animatedFrameOnly).toBe(false);
    const meta = await sharp(clipboardResult.png).metadata();
    expect(meta.format).toBe("png");
    expect(meta.space).toBe("srgb");
    expect(meta.width).toBe(24);
    expect(meta.height).toBe(16);

    let thumbErr: unknown;
    try {
      await processRemoteImage(
        { kind: "thumbnail", width: 24, height: 16, method: "scale" },
        tiffBytes,
      );
    } catch (error) {
      thumbErr = error;
    }
    expect(isRemoteImageError(thumbErr)).toBe(true);
    expect((thumbErr as RemoteImageError).code).toBe("unsupported_image");

    const heicHeader = Buffer.from([
      0x00, 0x00, 0x00, 0x18,
      0x66, 0x74, 0x79, 0x70, // ftyp
      0x68, 0x65, 0x69, 0x63, // heic
      0x00, 0x00, 0x00, 0x00,
      0x6d, 0x69, 0x66, 0x31,
      0x68, 0x65, 0x69, 0x63,
    ]);
    let heicErr: unknown;
    try {
      await processRemoteImage({ kind: "clipboard" }, heicHeader);
    } catch (error) {
      heicErr = error;
    }
    expect(isRemoteImageError(heicErr)).toBe(true);
    expect((heicErr as RemoteImageError).code).toBe("unsupported_image");
  });
});
