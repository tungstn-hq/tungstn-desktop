import jsQR from "jsqr";
import { describe, expect, it } from "vitest";
import { encodeQrLoginImage } from "./qr-login-image";

describe("SDK byte-mode QR image", () => {
  it.each([
    [0, 255, 128, 192, 193, 245, 254, 0, 10, 13],
    Array.from({ length: 256 }, (_, value) => value),
    [...new TextEncoder().encode("SYNTHETIC-QR-FIXTURE"), 0, 255],
  ])("decodes the exact bytes with an independent decoder", (...bytes: number[]) => {
    const image = encodeQrLoginImage(bytes);
    const width = (image.size + 8) * 4;
    const pixels = new Uint8ClampedArray(width * width * 4).fill(255);
    for (let row = 0; row < image.size; row += 1) {
      for (let col = 0; col < image.size; col += 1) {
        if (!image.modules[row * image.size + col]) continue;
        for (let y = 0; y < 4; y += 1) {
          for (let x = 0; x < 4; x += 1) {
            const offset = (((row + 4) * 4 + y) * width + (col + 4) * 4 + x) * 4;
            pixels[offset] = pixels[offset + 1] = pixels[offset + 2] = 0;
          }
        }
      }
    }
    expect(jsQR(pixels, width, width)?.binaryData).toEqual(bytes);
  });

  it.each([[], [-1], [256], [1.5], [NaN], "text", new Array(2332).fill(0)])("rejects invalid input instead of clamping or encoding it as text", (bytes) => {
    expect(() => encodeQrLoginImage(bytes)).toThrow("Invalid QR image");
  });
});
