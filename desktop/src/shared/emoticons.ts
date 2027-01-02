import { useSyncExternalStore } from "react";
import { EmoticonUsage, type Emoticon, type EmoticonPack } from "@/core/types";
import { isMxcUrl } from "./media-thumbnail-cache-url";

export interface EffectiveEmoticonEntry {
  pack: EmoticonPack;
  emoticon: Emoticon;
  usage: EmoticonUsage;
  source: "room" | "space" | "account";
  /** Originating Matrix room/space ID when inherited from a space or global pack. */
  sourceRoomId?: string;
}

export function resolveEmoticonUsage(packUsage: EmoticonUsage, emoticonUsage: EmoticonUsage): EmoticonUsage {
  void emoticonUsage;
  return packUsage;
}

export function supportsEmojiUsage(usage: EmoticonUsage): boolean {
  return usage === EmoticonUsage.Emoji
    || usage === EmoticonUsage.All
    || usage === EmoticonUsage.Inherit;
}

export function supportsStickerUsage(usage: EmoticonUsage): boolean {
  return usage === EmoticonUsage.Sticker
    || usage === EmoticonUsage.All
    || usage === EmoticonUsage.Inherit;
}

export interface ScopedEmoticonPacksInput {
  roomPacks?: EmoticonPack[];
  spacePacks?: EmoticonPack[];
  accountPacks?: EmoticonPack[];
  /** Optional room IDs parallel to `spacePacks` for disambiguating distinct ancestor spaces. */
  spacePackRoomIds?: readonly (string | undefined)[];
  /** Optional room IDs parallel to `accountPacks` for disambiguating distinct global pack source rooms. */
  accountPackRoomIds?: readonly (string | undefined)[];
}

export function buildScopedEmoticonEntries({
  roomPacks = [],
  spacePacks = [],
  accountPacks = [],
  spacePackRoomIds,
  accountPackRoomIds,
}: ScopedEmoticonPacksInput): EffectiveEmoticonEntry[] {
  const entries: EffectiveEmoticonEntry[] = [];
  const seenShortcodes = new Set<string>();

  const appendEntries = (
    packs: EmoticonPack[],
    source: EffectiveEmoticonEntry["source"],
    sourceRoomIds?: readonly (string | undefined)[],
  ) => {
    for (let index = 0; index < packs.length; index += 1) {
      const pack = packs[index]!;
      const sourceRoomId = sourceRoomIds?.[index];
      for (const emoticon of pack.emoticons) {
        if (!emoticon.shortcode || seenShortcodes.has(emoticon.shortcode)) continue;
        seenShortcodes.add(emoticon.shortcode);
        const entry: EffectiveEmoticonEntry = {
          pack,
          emoticon,
          usage: resolveEmoticonUsage(pack.usage, emoticon.usage),
          source,
        };
        if (sourceRoomId !== undefined) {
          entry.sourceRoomId = sourceRoomId;
        }
        entries.push(entry);
      }
    }
  };

  appendEntries(roomPacks, "room");
  appendEntries(spacePacks, "space", spacePackRoomIds);
  appendEntries(accountPacks, "account", accountPackRoomIds);

  return entries;
}

export function buildEffectiveEmoticonEntries(
  roomPacks: EmoticonPack[],
  accountPacks: EmoticonPack[] = [],
): EffectiveEmoticonEntry[] {
  return buildScopedEmoticonEntries({ roomPacks, accountPacks });
}

export function filterEffectiveEmojiEntries(
  entries: readonly EffectiveEmoticonEntry[],
): EffectiveEmoticonEntry[] {
  return entries.filter((entry) => entry.emoticon.url && supportsEmojiUsage(entry.usage));
}

export function selectPreferredEmoticonUrl(emoticon: Pick<
  Emoticon,
  "url" | "local_url" | "repair_url" | "last_validated_url" | "bad_candidate_urls"
>): string {
  const candidates = [emoticon.local_url, emoticon.repair_url, emoticon.url]
    .filter((value): value is string => Boolean(value?.trim()));
  const uniqueCandidates = [...new Set(candidates)];
  const badCandidates = new Set(emoticon.bad_candidate_urls);

  if (
    emoticon.last_validated_url
    && uniqueCandidates.includes(emoticon.last_validated_url)
    && !badCandidates.has(emoticon.last_validated_url)
  ) {
    return emoticon.last_validated_url;
  }

  return uniqueCandidates.find((candidate) => !badCandidates.has(candidate)) ?? emoticon.url;
}

export function selectOriginalEmoticonUrl(emoticon: Pick<Emoticon, "url" | "image">): string {
  return emoticon.image.url || emoticon.url;
}

export function selectPortableEmoticonMxcUrl(emoticon: Pick<
  Emoticon,
  "url" | "repair_url" | "bad_candidate_urls"
> & {
  image?: Pick<Emoticon["image"], "url"> | null;
}): string | null {
  const mxcCandidates = [emoticon.image?.url, emoticon.url, emoticon.repair_url]
    .map((value) => value?.trim() ?? "")
    .filter((value) => value.length > 0 && isMxcUrl(value));
  if (mxcCandidates.length === 0) return null;

  const badCandidates = new Set(emoticon.bad_candidate_urls);
  return mxcCandidates.find((candidate) => !badCandidates.has(candidate)) ?? mxcCandidates[0] ?? null;
}

export const PACK_USAGE_OPTIONS = [
  EmoticonUsage.Emoji,
  EmoticonUsage.Sticker,
  EmoticonUsage.All,
] as const;

export type PackUsageOption = typeof PACK_USAGE_OPTIONS[number];

export const SUPPORTED_EMOTICON_ACCEPT =
  "image/png,image/jpeg,image/webp,image/gif,image/bmp,image/tiff";

export const SUPPORTED_EMOTICON_MIME_TYPES: ReadonlySet<string> = new Set(
  SUPPORTED_EMOTICON_ACCEPT.split(","),
);

const SUPPORTED_EMOTICON_EXTENSION_RE = /\.(?:png|jpe?g|webp|gif|bmp|tiff)$/i;

export function isSupportedRasterImageFile(file: Pick<File, "name" | "type">): boolean {
  const mimeType = file.type.trim().toLowerCase();
  if (mimeType.length > 0) {
    return SUPPORTED_EMOTICON_MIME_TYPES.has(mimeType);
  }
  return SUPPORTED_EMOTICON_EXTENSION_RE.test(file.name.trim());
}

export const MAX_EMOTICON_UPLOAD_BYTES = 8 * 1024 * 1024;
export const MAX_ROLE_ICON_UPLOAD_BYTES = 8 * 1024 * 1024;

export const SHORTCODE_VALID_PATTERN = /^[A-Za-z0-9_+-]+$/;

export type ShortcodeValidationError = "empty" | "invalid" | "duplicate" | null;

export function usageLabel(usage: EmoticonUsage): string {
  switch (usage) {
    case EmoticonUsage.Emoji:
      return "Emoji";
    case EmoticonUsage.Sticker:
      return "Sticker";
    case EmoticonUsage.All:
      return "Emoji & Sticker";
    case EmoticonUsage.Inherit:
      return "Follow Pack";
  }
}

export function normalizeShortcodeInput(raw: string): string {
  return raw.trim().replace(/^:+|:+$/g, "");
}

export function shortcodeFromFilename(filename: string): string {
  const withoutExtension = filename.replace(/\.[^/.]+$/, "");
  const normalized = withoutExtension
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_+-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
  return normalized || "emoji";
}

export function uniqueShortcode(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base;
  let suffix = 2;
  while (taken.has(`${base}_${suffix}`)) {
    suffix += 1;
  }
  return `${base}_${suffix}`;
}

export function validateShortcode(
  raw: string,
  existingShortcodes?: ReadonlySet<string>,
  currentShortcode?: string,
): ShortcodeValidationError {
  const normalized = normalizeShortcodeInput(raw);
  if (!normalized) return "empty";
  if (!SHORTCODE_VALID_PATTERN.test(normalized)) return "invalid";
  if (
    existingShortcodes
    && normalized !== currentShortcode
    && existingShortcodes.has(normalized)
  ) {
    return "duplicate";
  }
  return null;
}

export async function fileToBytes(file: File | null): Promise<{ bytes: number[]; mimeType: string } | null> {
  if (!file) return null;
  const bytes = Array.from(new Uint8Array(await file.arrayBuffer()));
  return { bytes, mimeType: file.type || "application/octet-stream" };
}

let emoticonPacksRevision = 0;
const emoticonPacksListeners = new Set<() => void>();
const emoticonPacksInvalidators = new Set<() => void>();

export function registerEmoticonPacksInvalidator(invalidator: () => void): () => void {
  emoticonPacksInvalidators.add(invalidator);
  return () => {
    emoticonPacksInvalidators.delete(invalidator);
  };
}

export function bumpEmoticonPacksRevision(): void {
  emoticonPacksRevision += 1;
  for (const listener of emoticonPacksListeners) {
    listener();
  }
}

export function notifyEmoticonPacksChanged(): void {
  for (const invalidator of emoticonPacksInvalidators) {
    invalidator();
  }
  bumpEmoticonPacksRevision();
}

function subscribeEmoticonPacksRevision(listener: () => void): () => void {
  emoticonPacksListeners.add(listener);
  return () => {
    emoticonPacksListeners.delete(listener);
  };
}

function getEmoticonPacksRevision(): number {
  return emoticonPacksRevision;
}

export function useEmoticonPacksRevision(): number {
  return useSyncExternalStore(
    subscribeEmoticonPacksRevision,
    getEmoticonPacksRevision,
    getEmoticonPacksRevision,
  );
}
