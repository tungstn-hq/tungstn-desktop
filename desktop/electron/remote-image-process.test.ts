import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { processRemoteImage } from "./remote-image-process";

describe("processRemoteImage clipboard job", () => {
  it("preserves full original dimensions when converting WebP to lossless PNG for clipboard", async () => {
    const webpBytes = await sharp({
      create: {
        width: 120,
        height: 75,
        channels: 4,
        background: { r: 24, g: 144, b: 255, alpha: 1 },
      },
    })
      .webp()
      .toBuffer();

    const output = await processRemoteImage({ kind: "clipboard" }, webpBytes);
    expect(Buffer.isBuffer(output)).toBe(true);
    const meta = await sharp(output as Buffer).metadata();
    expect(meta.format).toBe("png");
    expect(meta.width).toBe(120);
    expect(meta.height).toBe(75);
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
    const meta = await sharp(output as Buffer).metadata();
    expect(meta.format).toBe("png");
    expect(meta.width).toBe(40);
    expect(meta.height).toBe(60);
  });

  it("rejects non-image payloads for clipboard", async () => {
    await expect(
      processRemoteImage({ kind: "clipboard" }, Buffer.from("not an image")),
    ).rejects.toThrow("Unsupported image");
  });
});
