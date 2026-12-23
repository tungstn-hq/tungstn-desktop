import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";
import { isAnimatedImage } from "./animated-image-metadata";

vi.mock("./remote-image-service", async () => ({ runRemoteImage: (await import("./remote-image-process")).processRemoteImage }));

describe("isAnimatedImage", () => {
  it("distinguishes a static image from a multi-frame animation", async () => {
    const firstFrame = await createFrame("#ff0000");
    const secondFrame = await createFrame("#0000ff");
    const animatedGif = await sharp([firstFrame, secondFrame], {
      join: { animated: true },
    }).gif({
      delay: [100, 100],
      keepDuplicateFrames: true,
    }).toBuffer();

    await expect(isAnimatedImage(firstFrame)).resolves.toBe(false);
    await expect(isAnimatedImage(animatedGif)).resolves.toBe(true);
  });

  it("treats invalid image bytes as non-animated", async () => {
    await expect(
      isAnimatedImage(Buffer.from("not an image")),
    ).resolves.toBe(false);
  });
});

function createFrame(background: string): Promise<Buffer> {
  return sharp({
    create: {
      width: 2,
      height: 2,
      channels: 4,
      background,
    },
  }).png().toBuffer();
}

it("rejects vector images and over-budget dimensions before pixel decoding", async () => {
  const { processRemoteImage } = await import("./remote-image-process");
  const { crc32 } = await import("node:zlib");
  const header = await createFrame("#ff0000");
  header.writeUInt32BE(5001, 16);
  header.writeUInt32BE(5000, 20);
  header.writeUInt32BE(crc32(header.subarray(12, 29)), 29);
  for (const bytes of [header, Buffer.from("<svg></svg>")]) {
    await expect(processRemoteImage({ kind: "avatar", size: 32 }, bytes)).rejects.toThrow();
  }
});
