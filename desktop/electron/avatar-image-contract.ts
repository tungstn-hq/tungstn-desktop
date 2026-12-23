import path from "node:path";
import type {
  AvatarCropRecipe,
  AvatarImageTarget,
} from "./preload-api";

export type { AvatarCropRecipe, AvatarImageTarget };
export type ProfileImageTargetKind = AvatarImageTarget["kind"];

export const AVATAR_ASPECT_RATIO = 1;
export const AVATAR_MAX_OUTPUT_WIDTH = 512;
export const AVATAR_WEBP_QUALITY = 92;
export const AVATAR_MIN_ZOOM = 1;
export const AVATAR_MAX_ZOOM = 3;

export const PROFILE_BANNER_ASPECT_RATIO = 5 / 2;
export const PROFILE_BANNER_MAX_OUTPUT_WIDTH = 1500;
export const PROFILE_BANNER_WEBP_QUALITY = 90;
export const PROFILE_BANNER_MAX_FRAMES = 180;

export const SPACE_BANNER_ASPECT_RATIO = 5 / 2;
export const SPACE_BANNER_MAX_OUTPUT_WIDTH = 2000;
export const SPACE_BANNER_WEBP_QUALITY = 92;
export const SPACE_BANNER_MAX_FRAMES = 180;

export const MEMBER_CARD_BG_ASPECT_RATIO = 9 / 2;
export const MEMBER_CARD_BG_MAX_OUTPUT_WIDTH = 900;
export const MEMBER_CARD_BG_WEBP_QUALITY = 88;
export const MEMBER_CARD_BG_MAX_FRAMES = 180;

export interface ImageProcessingSpec {
  aspectRatio: number;
  maxOutputWidth: number;
  webpQuality: number;
  maxFrames: number;
  minZoom: number;
  maxZoom: number;
}

const AVATAR_SPEC: ImageProcessingSpec = {
  aspectRatio: AVATAR_ASPECT_RATIO,
  maxOutputWidth: AVATAR_MAX_OUTPUT_WIDTH,
  webpQuality: AVATAR_WEBP_QUALITY,
  maxFrames: 300,
  minZoom: AVATAR_MIN_ZOOM,
  maxZoom: AVATAR_MAX_ZOOM,
};

export const IMAGE_PROCESSING_SPECS: Record<ProfileImageTargetKind, ImageProcessingSpec> = {
  profile: AVATAR_SPEC,
  room: AVATAR_SPEC,
  space: AVATAR_SPEC,
  "profile-banner": {
    aspectRatio: PROFILE_BANNER_ASPECT_RATIO,
    maxOutputWidth: PROFILE_BANNER_MAX_OUTPUT_WIDTH,
    webpQuality: PROFILE_BANNER_WEBP_QUALITY,
    maxFrames: PROFILE_BANNER_MAX_FRAMES,
    minZoom: AVATAR_MIN_ZOOM,
    maxZoom: AVATAR_MAX_ZOOM,
  },
  "space-banner": {
    aspectRatio: SPACE_BANNER_ASPECT_RATIO,
    maxOutputWidth: SPACE_BANNER_MAX_OUTPUT_WIDTH,
    webpQuality: SPACE_BANNER_WEBP_QUALITY,
    maxFrames: SPACE_BANNER_MAX_FRAMES,
    minZoom: AVATAR_MIN_ZOOM,
    maxZoom: AVATAR_MAX_ZOOM,
  },
  "member-card-background": {
    aspectRatio: MEMBER_CARD_BG_ASPECT_RATIO,
    maxOutputWidth: MEMBER_CARD_BG_MAX_OUTPUT_WIDTH,
    webpQuality: MEMBER_CARD_BG_WEBP_QUALITY,
    maxFrames: MEMBER_CARD_BG_MAX_FRAMES,
    minZoom: AVATAR_MIN_ZOOM,
    maxZoom: AVATAR_MAX_ZOOM,
  },
};

export function getImageProcessingSpec(kind: ProfileImageTargetKind = "profile"): ImageProcessingSpec {
  return IMAGE_PROCESSING_SPECS[kind];
}

export interface AvatarImageRequest {
  crop: AvatarCropRecipe;
  grantId: string;
  target: AvatarImageTarget;
  skipMetadataStripping?: boolean;
}

export interface AvatarImageWorkerRequest {
  crop: AvatarCropRecipe;
  outputPath: string;
  sourcePath: string;
  targetKind?: ProfileImageTargetKind;
}

export type AvatarImageWorkerResponse =
  | { ok: true; mimeType: string; animated: boolean }
  | { ok: false; message: string };

export function parseAvatarImageRequest(value: unknown): AvatarImageRequest {
  const request = objectRecord(value, "Invalid avatar image request");
  if (
    request.skipMetadataStripping !== undefined
    && typeof request.skipMetadataStripping !== "boolean"
  ) {
    throw new Error("Invalid avatar image request");
  }
  return {
    crop: parseCropRecipe(request.crop),
    grantId: stringField(request, "grantId"),
    target: parseAvatarTarget(request.target),
    ...(request.skipMetadataStripping === true ? { skipMetadataStripping: true } : {}),
  };
}

export function parseAvatarImageWorkerRequest(
  value: unknown,
): AvatarImageWorkerRequest {
  const request = objectRecord(value, "Invalid avatar image worker request");
  const targetKind = request.targetKind === undefined
    ? "profile"
    : parseTargetKind(request.targetKind);
  return {
    crop: parseCropRecipe(request.crop),
    outputPath: absolutePathField(request, "outputPath"),
    sourcePath: absolutePathField(request, "sourcePath"),
    targetKind,
  };
}

export function isAvatarImageWorkerResponse(
  value: unknown,
): value is AvatarImageWorkerResponse {
  if (typeof value !== "object" || value === null) return false;
  const response = value as {
    ok?: unknown;
    mimeType?: unknown;
    animated?: unknown;
    message?: unknown;
  };
  if (response.ok === true) {
    return (
      typeof response.mimeType === "string"
      && response.mimeType.length > 0
      && (response.animated === undefined || typeof response.animated === "boolean")
    );
  }
  return (
    response.ok === false
    && typeof response.message === "string"
    && response.message.length > 0
  );
}

function parseTargetKind(value: unknown): ProfileImageTargetKind {
  if (
    value === "profile"
    || value === "room"
    || value === "space"
    || value === "profile-banner"
    || value === "space-banner"
    || value === "member-card-background"
  ) {
    return value;
  }
  throw new Error("Invalid avatar target");
}

function parseAvatarTarget(value: unknown): AvatarImageTarget {
  const target = objectRecord(value, "Invalid avatar target");
  const kind = stringField(target, "kind");
  const clientId = stringField(target, "clientId");
  if (kind === "profile") return { kind, clientId };
  if (kind === "profile-banner") return { kind, clientId };
  if (kind === "member-card-background") return { kind, clientId };
  if (kind === "room") {
    return { kind, clientId, roomId: stringField(target, "roomId") };
  }
  if (kind === "space") {
    return { kind, clientId, spaceId: stringField(target, "spaceId") };
  }
  if (kind === "space-banner") {
    return { kind, clientId, spaceId: stringField(target, "spaceId") };
  }
  throw new Error("Invalid avatar target");
}

function parseCropRecipe(value: unknown): AvatarCropRecipe {
  const crop = objectRecord(value, "Invalid avatar crop recipe");
  return {
    positionX: boundedNumber(crop, "positionX", 0, 1),
    positionY: boundedNumber(crop, "positionY", 0, 1),
    zoom: boundedNumber(crop, "zoom", AVATAR_MIN_ZOOM, AVATAR_MAX_ZOOM),
  };
}

function absolutePathField(
  value: Record<string, unknown>,
  key: string,
): string {
  const filePath = stringField(value, key);
  if (!path.isAbsolute(filePath) || filePath.includes("\0")) {
    throw new Error("Avatar image paths must be absolute");
  }
  return filePath;
}

function boundedNumber(
  value: Record<string, unknown>,
  key: string,
  min: number,
  max: number,
): number {
  const field = value[key];
  if (
    typeof field !== "number"
    || !Number.isFinite(field)
    || field < min
    || field > max
  ) {
    throw new Error(`Avatar crop ${key} is out of range`);
  }
  return field;
}

function stringField(value: Record<string, unknown>, key: string): string {
  const field = value[key];
  if (typeof field !== "string" || field.length === 0) {
    throw new Error("Invalid avatar image request");
  }
  return field;
}

function objectRecord(
  value: unknown,
  message: string,
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(message);
  }
  return value as Record<string, unknown>;
}
