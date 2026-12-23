import { copyFile } from "node:fs/promises";
import sharp, {
  type Metadata,
  type SharpOptions,
  type WebpOptions,
} from "sharp";
import {
  getImageProcessingSpec,
  type AvatarCropRecipe,
  type AvatarImageWorkerRequest,
  type ImageProcessingSpec,
} from "./avatar-image-contract";

const MAX_AVATAR_INPUT_PIXELS = 100_000_000;

interface ImageSize {
  height: number;
  width: number;
}

export interface AvatarImagePlan {
  cropRect: {
    height: number;
    left: number;
    top: number;
    width: number;
  };
  identity: boolean;
  outputSize: ImageSize;
}

export interface StagedImageResult {
  mimeType: string;
  animated: boolean;
}

export async function stageAvatarImage(
  request: AvatarImageWorkerRequest,
): Promise<StagedImageResult> {
  const spec = getImageProcessingSpec(request.targetKind);
  const probeOptions: SharpOptions = {
    animated: true,
    failOn: "warning",
    limitInputPixels: MAX_AVATAR_INPUT_PIXELS,
  };
  const metadata = await sharp(request.sourcePath, probeOptions).metadata();
  const mimeType = mimeTypeForMetadata(metadata);
  const pages = metadata.pages ?? 1;
  const isAnimated = pages > 1;
  if (pages > spec.maxFrames) {
    throw new Error(`Image animations cannot exceed ${spec.maxFrames} frames`);
  }

  const sourceSize = frameSizeForMetadata(metadata, pages, isAnimated);
  const plan = resolveAvatarImagePlan(
    sourceSize.width,
    sourceSize.height,
    request.crop,
    spec,
  );
  if (plan.identity) {
    await copyFile(request.sourcePath, request.outputPath);
    return { mimeType, animated: isAnimated };
  }

  // `autoOrient: true` throws on multi-page images with 90/270 deg EXIF tags in sharp/libvips.
  const pipelineOptions: SharpOptions = {
    animated: true,
    autoOrient: !isAnimated,
    failOn: "warning",
    limitInputPixels: MAX_AVATAR_INPUT_PIXELS,
  };

  const webpOptions: WebpOptions = {
    effort: 4,
    quality: spec.webpQuality,
  };
  if (isAnimated && metadata.loop !== undefined) {
    webpOptions.loop = metadata.loop;
  }
  if (isAnimated && metadata.delay?.length) {
    webpOptions.delay = metadata.delay;
  }

  const info = await sharp(request.sourcePath, pipelineOptions)
    .extract(plan.cropRect)
    .resize(plan.outputSize.width, plan.outputSize.height, { fit: "fill" })
    .webp(webpOptions)
    .toFile(request.outputPath);
  if (info.format !== "webp") {
    throw new Error("Image processing did not produce WebP output");
  }
  return { mimeType: "image/webp", animated: isAnimated };
}

export function resolveAvatarImagePlan(
  sourceWidth: number,
  sourceHeight: number,
  crop: AvatarCropRecipe,
  spec: ImageProcessingSpec = getImageProcessingSpec("profile"),
): AvatarImagePlan {
  if (
    !Number.isInteger(sourceWidth)
    || !Number.isInteger(sourceHeight)
    || sourceWidth <= 0
    || sourceHeight <= 0
  ) {
    throw new Error("Avatar image dimensions are invalid");
  }

  const zoom = Math.max(1, crop.zoom);
  const sourceRatio = sourceWidth / sourceHeight;
  let baseWidth = sourceWidth;
  let baseHeight = sourceHeight;
  if (sourceRatio > spec.aspectRatio) {
    baseWidth = sourceHeight * spec.aspectRatio;
  } else {
    baseHeight = sourceWidth / spec.aspectRatio;
  }

  const cropWidth = baseWidth / zoom;
  const cropHeight = baseHeight / zoom;
  const x = Math.max(0, sourceWidth - cropWidth) * clamp01(crop.positionX);
  const y = Math.max(0, sourceHeight - cropHeight) * clamp01(crop.positionY);
  const left = clampInteger(Math.round(x), 0, sourceWidth - 1);
  const top = clampInteger(Math.round(y), 0, sourceHeight - 1);
  const right = clampInteger(
    Math.round(x + cropWidth),
    left + 1,
    sourceWidth,
  );
  const bottom = clampInteger(
    Math.round(y + cropHeight),
    top + 1,
    sourceHeight,
  );
  const cropRect = {
    left,
    top,
    width: right - left,
    height: bottom - top,
  };
  const outputWidth = Math.max(
    1,
    Math.min(cropRect.width, spec.maxOutputWidth),
  );
  const outputHeight = Math.max(
    1,
    Math.round(outputWidth / spec.aspectRatio),
  );
  const outputSize = { width: outputWidth, height: outputHeight };

  return {
    cropRect,
    identity:
      cropRect.left === 0
      && cropRect.top === 0
      && cropRect.width === sourceWidth
      && cropRect.height === sourceHeight
      && outputSize.width === sourceWidth
      && outputSize.height === sourceHeight,
    outputSize,
  };
}

function frameSizeForMetadata(
  metadata: Metadata,
  pages: number,
  isAnimated: boolean,
): ImageSize {
  if (isAnimated) {
    const width = metadata.width;
    const height = metadata.pageHeight ?? (metadata.height ? metadata.height / pages : undefined);
    if (!Number.isInteger(width) || !Number.isInteger(height)) {
      throw new Error("Avatar image dimensions are unavailable");
    }
    return { width: width!, height: height! };
  }

  const width = metadata.autoOrient.width;
  const height = metadata.autoOrient.height;
  if (!Number.isInteger(width) || !Number.isInteger(height)) {
    throw new Error("Avatar image dimensions are unavailable");
  }
  return { width, height };
}

function mimeTypeForMetadata(metadata: Metadata): string {
  switch (metadata.format) {
    case "jpeg":
      return "image/jpeg";
    case "png":
      return "image/png";
    case "gif":
      return "image/gif";
    case "webp":
      return "image/webp";
    default:
      throw new Error("Avatar must be a JPEG, PNG, GIF, or WebP image");
  }
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function clampInteger(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
