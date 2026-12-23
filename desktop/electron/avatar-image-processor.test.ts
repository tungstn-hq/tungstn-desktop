import {
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import {
  getImageProcessingSpec,
  parseAvatarImageRequest,
  parseAvatarImageWorkerRequest,
} from "./avatar-image-contract";
import {
  resolveAvatarImagePlan,
  stageAvatarImage,
} from "./avatar-image-processor";

const temporaryDirectories: string[] = [];
const defaultCrop = { positionX: 0.5, positionY: 0.5, zoom: 1 };

describe("avatar image request validation", () => {
  it("accepts a bounded crop recipe and typed target", () => {
    expect(parseAvatarImageRequest({
      crop: defaultCrop,
      grantId: "picked-avatar",
      target: {
        kind: "room",
        clientId: "client-1",
        roomId: "!room:example.org",
      },
    })).toEqual({
      crop: defaultCrop,
      grantId: "picked-avatar",
      target: {
        kind: "room",
        clientId: "client-1",
        roomId: "!room:example.org",
      },
    });
  });

  it("accepts profile-banner, space-banner, and member-card-background targets", () => {
    expect(parseAvatarImageRequest({
      crop: defaultCrop,
      grantId: "picked-banner",
      target: { kind: "profile-banner", clientId: "client-1" },
    })).toEqual({
      crop: defaultCrop,
      grantId: "picked-banner",
      target: { kind: "profile-banner", clientId: "client-1" },
    });

    expect(parseAvatarImageRequest({
      crop: defaultCrop,
      grantId: "picked-space-banner",
      target: { kind: "space-banner", clientId: "client-1", spaceId: "!space:example.org" },
    })).toEqual({
      crop: defaultCrop,
      grantId: "picked-space-banner",
      target: { kind: "space-banner", clientId: "client-1", spaceId: "!space:example.org" },
    });

    expect(parseAvatarImageRequest({
      crop: defaultCrop,
      grantId: "picked-card",
      target: { kind: "member-card-background", clientId: "client-1" },
    })).toEqual({
      crop: defaultCrop,
      grantId: "picked-card",
      target: { kind: "member-card-background", clientId: "client-1" },
    });
  });

  it("rejects unsafe paths and out-of-range recipes", () => {
    const validRequest = {
      crop: defaultCrop,
      outputPath: path.resolve("/tmp/output"),
      sourcePath: path.resolve("/tmp/avatar.gif"),
    };
    expect(() => parseAvatarImageWorkerRequest({
      ...validRequest,
      sourcePath: "relative/avatar.gif",
    })).toThrow("Avatar image paths must be absolute");
    expect(() => parseAvatarImageWorkerRequest({
      ...validRequest,
      crop: { ...defaultCrop, zoom: 4 },
    })).toThrow("Avatar crop zoom is out of range");
  });
});

describe("avatar image planning", () => {
  it("recognizes a small square image that can pass through unchanged", () => {
    expect(resolveAvatarImagePlan(256, 256, defaultCrop)).toEqual({
      cropRect: { left: 0, top: 0, width: 256, height: 256 },
      identity: true,
      outputSize: { width: 256, height: 256 },
    });
  });

  it("normalizes a centered wide image to a square crop", () => {
    expect(resolveAvatarImagePlan(400, 200, defaultCrop)).toEqual({
      cropRect: { left: 100, top: 0, width: 200, height: 200 },
      identity: false,
      outputSize: { width: 200, height: 200 },
    });
  });

  it("downsizes otherwise unchanged square images above the avatar limit", () => {
    expect(resolveAvatarImagePlan(1024, 1024, defaultCrop)).toMatchObject({
      identity: false,
      outputSize: { width: 512, height: 512 },
    });
  });

  it("computes non-square output dimensions for 5:2 profile/space banners and 9:2 member card backgrounds", () => {
    const bannerSpec = getImageProcessingSpec("profile-banner");
    expect(resolveAvatarImagePlan(3000, 1200, defaultCrop, bannerSpec)).toMatchObject({
      identity: false,
      outputSize: { width: 1500, height: 600 },
    });
    expect(resolveAvatarImagePlan(1000, 400, defaultCrop, bannerSpec)).toMatchObject({
      identity: true,
      outputSize: { width: 1000, height: 400 },
    });

    const spaceBannerSpec = getImageProcessingSpec("space-banner");
    expect(resolveAvatarImagePlan(4000, 1600, defaultCrop, spaceBannerSpec)).toMatchObject({
      identity: false,
      outputSize: { width: 2000, height: 800 },
    });
    expect(resolveAvatarImagePlan(1600, 640, defaultCrop, spaceBannerSpec)).toMatchObject({
      identity: true,
      outputSize: { width: 1600, height: 640 },
    });

    const cardSpec = getImageProcessingSpec("member-card-background");
    expect(resolveAvatarImagePlan(1800, 400, defaultCrop, cardSpec)).toMatchObject({
      identity: false,
      outputSize: { width: 900, height: 200 },
    });
    expect(resolveAvatarImagePlan(450, 100, defaultCrop, cardSpec)).toMatchObject({
      identity: true,
      outputSize: { width: 450, height: 100 },
    });
  });
});

describe("avatar image processing", () => {
  afterEach(async () => {
    await Promise.all(
      temporaryDirectories.splice(0).map((directory) =>
        rm(directory, { recursive: true, force: true })
      ),
    );
  });

  it("keeps exact-fit animated GIF bytes and MIME type unchanged", async () => {
    const input = await createAnimatedGif(32, 32);
    const paths = await writeTemporaryImage(input, "avatar.gif");

    const result = await stageAvatarImage({
      crop: defaultCrop,
      outputPath: paths.outputPath,
      sourcePath: paths.inputPath,
    });

    expect(result.mimeType).toBe("image/gif");
    expect(await readFile(paths.outputPath)).toEqual(input);
  });

  it("crops every GIF frame and emits animated WebP", async () => {
    const input = await createAnimatedGif(64, 32);
    const paths = await writeTemporaryImage(input, "avatar.gif");

    const result = await stageAvatarImage({
      crop: defaultCrop,
      outputPath: paths.outputPath,
      sourcePath: paths.inputPath,
    });
    const outputMetadata = await sharp(paths.outputPath, {
      animated: true,
    }).metadata();

    expect(result.mimeType).toBe("image/webp");
    expect(outputMetadata.format).toBe("webp");
    expect(outputMetadata.width).toBe(32);
    expect(outputMetadata.pageHeight).toBe(32);
    expect(outputMetadata.pages).toBe(2);
    expect(outputMetadata.delay).toEqual([100, 100]);
  });

  it("crops every animated WebP frame and keeps animated WebP output", async () => {
    const input = await createAnimatedWebp(64, 32);
    const paths = await writeTemporaryImage(input, "avatar.webp");

    const result = await stageAvatarImage({
      crop: defaultCrop,
      outputPath: paths.outputPath,
      sourcePath: paths.inputPath,
    });
    const outputMetadata = await sharp(paths.outputPath, {
      animated: true,
    }).metadata();

    expect(result.mimeType).toBe("image/webp");
    expect(result.animated).toBe(true);
    expect(outputMetadata.format).toBe("webp");
    expect(outputMetadata.width).toBe(32);
    expect(outputMetadata.pageHeight).toBe(32);
    expect(outputMetadata.pages).toBe(2);
    expect(outputMetadata.delay).toEqual([100, 100]);
  });

  it("crops a 3-frame square animated GIF to 5:2 profile-banner and 9:2 member-card-background preserving all frames and delays", async () => {
    const input = await createMultiFrameGif(120, 120, [80, 120, 160]);
    const bannerPaths = await writeTemporaryImage(input, "banner.gif");

    const bannerResult = await stageAvatarImage({
      crop: { positionX: 0.5, positionY: 0.5, zoom: 1 },
      outputPath: bannerPaths.outputPath,
      sourcePath: bannerPaths.inputPath,
      targetKind: "profile-banner",
    });
    const bannerMeta = await sharp(bannerPaths.outputPath, { animated: true }).metadata();
    expect(bannerResult).toEqual({ mimeType: "image/webp", animated: true });
    expect(bannerMeta.width).toBe(120);
    expect(bannerMeta.pageHeight).toBe(48);
    expect(bannerMeta.pages).toBe(3);
    expect(bannerMeta.delay).toEqual([80, 120, 160]);
    expect(bannerMeta.loop).toBe(0);

    const cardPaths = await writeTemporaryImage(input, "card.gif");
    const cardResult = await stageAvatarImage({
      crop: { positionX: 0.5, positionY: 0.5, zoom: 1 },
      outputPath: cardPaths.outputPath,
      sourcePath: cardPaths.inputPath,
      targetKind: "member-card-background",
    });
    const cardMeta = await sharp(cardPaths.outputPath, { animated: true }).metadata();
    expect(cardResult).toEqual({ mimeType: "image/webp", animated: true });
    expect(cardMeta.width).toBe(120);
    expect(cardMeta.pageHeight).toBe(27);
    expect(cardMeta.pages).toBe(3);
    expect(cardMeta.delay).toEqual([80, 120, 160]);
    expect(cardMeta.loop).toBe(0);
  });

  it("handles animated WebP with 90-degree EXIF orientation without throwing", async () => {
    const frames = await createAnimationFrames(90, 60);
    const rotatedAnimatedWebp = await sharp([...frames], { join: { animated: true } })
      .withExif({ IFD0: { Orientation: "6" } })
      .webp({ delay: [100, 100], loop: 0 })
      .toBuffer();
    const paths = await writeTemporaryImage(rotatedAnimatedWebp, "rotated.webp");

    const result = await stageAvatarImage({
      crop: defaultCrop,
      outputPath: paths.outputPath,
      sourcePath: paths.inputPath,
      targetKind: "member-card-background",
    });
    const meta = await sharp(paths.outputPath, { animated: true }).metadata();

    expect(result).toEqual({ mimeType: "image/webp", animated: true });
    expect(meta.width).toBe(90);
    expect(meta.pageHeight).toBe(20);
    expect(meta.pages).toBe(2);
  });

  it("rejects animations exceeding the target maxFrames limit cleanly", async () => {
    const [frameA, frameB] = await createAnimationFrames(18, 4);
    const frames = Array.from({ length: 181 }, (_, index) => (index % 2 === 0 ? frameA : frameB));
    const tooManyFrames = await sharp(frames, { join: { animated: true } })
      .gif({ delay: Array.from({ length: 181 }, () => 40), keepDuplicateFrames: true, loop: 0 })
      .toBuffer();
    const paths = await writeTemporaryImage(tooManyFrames, "long.gif");

    await expect(stageAvatarImage({
      crop: defaultCrop,
      outputPath: paths.outputPath,
      sourcePath: paths.inputPath,
      targetKind: "member-card-background",
    })).rejects.toThrow("Image animations cannot exceed 180 frames");
  });
});

async function createMultiFrameGif(
  width: number,
  height: number,
  delays: number[],
): Promise<Buffer> {
  const colors = ["#ff0000", "#00ff00", "#0000ff"];
  const frames = await Promise.all(
    delays.map((_, index) =>
      sharp({
        create: {
          width,
          height,
          channels: 4,
          background: colors[index % colors.length]!,
        },
      }).png().toBuffer(),
    ),
  );
  return sharp(frames, { join: { animated: true } })
    .gif({
      delay: delays,
      keepDuplicateFrames: true,
      loop: 0,
    })
    .toBuffer();
}

async function createAnimatedGif(width: number, height: number): Promise<Buffer> {
  const [firstFrame, secondFrame] = await createAnimationFrames(width, height);
  return sharp([firstFrame, secondFrame], {
    join: { animated: true },
  })
    .gif({
      delay: [100, 100],
      keepDuplicateFrames: true,
      loop: 0,
    })
    .toBuffer();
}

async function createAnimatedWebp(width: number, height: number): Promise<Buffer> {
  const [firstFrame, secondFrame] = await createAnimationFrames(width, height);
  return sharp([firstFrame, secondFrame], {
    join: { animated: true },
  })
    .webp({
      delay: [100, 100],
      loop: 0,
    })
    .toBuffer();
}

async function createAnimationFrames(
  width: number,
  height: number,
): Promise<[Buffer, Buffer]> {
  const firstFrame = await sharp({
    create: {
      width,
      height,
      channels: 4,
      background: "#ff0000",
    },
  }).png().toBuffer();
  const secondFrame = await sharp({
    create: {
      width,
      height,
      channels: 4,
      background: "#0000ff",
    },
  }).png().toBuffer();
  return [firstFrame, secondFrame];
}

async function writeTemporaryImage(
  bytes: Buffer,
  filename: string,
): Promise<{ inputPath: string; outputPath: string }> {
  const directory = await mkdtemp(path.join(tmpdir(), "tungstn-avatar-image-"));
  temporaryDirectories.push(directory);
  const inputPath = path.join(directory, filename);
  await writeFile(inputPath, bytes);
  return {
    inputPath,
    outputPath: path.join(directory, "output"),
  };
}
