import type { TFunction } from "i18next";
import type { Emoticon, EmoticonPack } from "@/core/types";
import {
  buildScopedEmoticonEntries,
  filterEffectiveEmojiEntries,
  selectPreferredEmoticonUrl,
  supportsStickerUsage,
  type EffectiveEmoticonEntry,
} from "@/shared/emoticons";
import type { GifSearchResult } from "../composer/gif-picker";

export {
  buildEffectiveEmoticonEntries,
  buildScopedEmoticonEntries,
  fileToBytes,
  filterEffectiveEmojiEntries,
  PACK_USAGE_OPTIONS,
  resolveEmoticonUsage,
  selectOriginalEmoticonUrl,
  selectPortableEmoticonMxcUrl,
  selectPreferredEmoticonUrl,
  supportsEmojiUsage,
  supportsStickerUsage,
  usageLabel,
  type EffectiveEmoticonEntry,
} from "@/shared/emoticons";

export const ROOM_EMOTICON_HEALTH_ORDER = [
  "RepairRequested",
  "Stale",
  "Orphaned",
  "MissingMetadata",
  "Cached",
  "Healthy",
  "AtRisk",
] as const;

export type RoomEmoticonHealth = typeof ROOM_EMOTICON_HEALTH_ORDER[number];

export interface RoomEmoticonDiagnostics {
  last_fetch_failed_at: number | null;
  last_validated_at: number | null;
  has_local_verified_copy: boolean;
  last_validated_url: string | null;
  last_request_opened_at: number | null;
}

export interface DeriveRoomEmoticonHealthInput {
  emoticon: Emoticon;
  diagnostics?: Partial<RoomEmoticonDiagnostics> | null;
  hasActiveRepairRequest?: boolean;
  isOrphaned?: boolean;
}

function clonePackWithoutEmoticons(pack: EmoticonPack): EmoticonPack {
  return {
    ...pack,
    emoticons: [],
  };
}

/**
 * Merges emoticon packs into deduplicated packs using `(roomPacks, accountPacks = [], spacePacks = [])`
 * argument order while applying **Room > Space > Account** shortcode precedence.
 */
export function buildEffectiveEmoticonPacks(
  roomPacks: EmoticonPack[],
  accountPacks: EmoticonPack[] = [],
  spacePacks: EmoticonPack[] = [],
): EmoticonPack[] {
  const mergedPacks: EmoticonPack[] = [];
  const seenShortcodes = new Set<string>();

  for (const sourcePack of [...roomPacks, ...spacePacks, ...accountPacks]) {
    let targetPack: EmoticonPack | null = null;

    for (const emoticon of sourcePack.emoticons) {
      if (!emoticon.shortcode || seenShortcodes.has(emoticon.shortcode)) continue;
      if (!targetPack) {
        targetPack = clonePackWithoutEmoticons(sourcePack);
        mergedPacks.push(targetPack);
      }
      targetPack.emoticons.push(emoticon);
      seenShortcodes.add(emoticon.shortcode);
    }
  }

  return mergedPacks;
}

/**
 * Builds a shortcode-to-preferred-URL map using `(roomPacks, accountPacks = [], spacePacks = [])`
 * argument order while applying **Room > Space > Account** shortcode precedence.
 */
export function buildEffectiveEmoticonMap(
  roomPacks: EmoticonPack[],
  accountPacks: EmoticonPack[] = [],
  spacePacks: EmoticonPack[] = [],
): Map<string, string> {
  const map = new Map<string, string>();

  for (const pack of buildEffectiveEmoticonPacks(roomPacks, accountPacks, spacePacks)) {
    for (const emoticon of pack.emoticons) {
      if (!emoticon.shortcode || !emoticon.url) continue;
      map.set(emoticon.shortcode, selectPreferredEmoticonUrl(emoticon));
    }
  }

  return map;
}

export interface EffectiveRoomEmoticonState {
  packs: EmoticonPack[];
  entries: EffectiveEmoticonEntry[];
  map: Map<string, string>;
  emojiEntries: EffectiveEmoticonEntry[];
  stickerEntries: EffectiveEmoticonEntry[];
  customMediaResults: GifSearchResult[];
}

/**
 * Builds combined effective emoji/sticker state using `(roomPacks, accountPacks = [], spacePacks = [])`
 * argument order while applying **Room > Space > Account** shortcode precedence.
 */
export function buildEffectiveRoomEmoticonState(
  roomPacks: EmoticonPack[],
  accountPacks: EmoticonPack[] = [],
  spacePacks: EmoticonPack[] = [],
): EffectiveRoomEmoticonState {
  const packs = buildEffectiveEmoticonPacks(roomPacks, accountPacks, spacePacks);
  const entries = buildScopedEmoticonEntries({ roomPacks, spacePacks, accountPacks });
  const map = buildEffectiveEmoticonMap(roomPacks, accountPacks, spacePacks);
  const emojiEntries = filterEffectiveEmojiEntries(entries);
  const stickerEntries = entries.filter((entry) => entry.emoticon.url && supportsStickerUsage(entry.usage));

  return {
    packs,
    entries,
    map,
    emojiEntries,
    stickerEntries,
    customMediaResults: stickerEntries.map((entry) => ({
      id: `custom:${entry.emoticon.shortcode}`,
      title: entry.emoticon.display_name?.trim() || `:${entry.emoticon.shortcode}:`,
      previewUrl: selectPreferredEmoticonUrl(entry.emoticon),
      fullResUrl: selectPreferredEmoticonUrl({ ...entry.emoticon, local_url: null }),
      width: 96,
      height: 96,
      mimeType: "image/webp",
    })),
  };
}

function normalizeDiagnostics(
  emoticon: Emoticon | null | undefined,
  current: Partial<RoomEmoticonDiagnostics> | null | undefined,
): RoomEmoticonDiagnostics {
  return {
    last_fetch_failed_at: current?.last_fetch_failed_at ?? emoticon?.last_fetch_failed_at ?? null,
    last_validated_at: current?.last_validated_at ?? emoticon?.last_validated_at ?? null,
    has_local_verified_copy: current?.has_local_verified_copy ?? emoticon?.has_local_verified_copy ?? false,
    last_validated_url: current?.last_validated_url ?? emoticon?.last_validated_url ?? null,
    last_request_opened_at: current?.last_request_opened_at ?? emoticon?.last_request_opened_at ?? null,
  };
}

export function deriveRoomEmoticonHealth({
  emoticon,
  diagnostics,
  hasActiveRepairRequest = false,
  isOrphaned = false,
}: DeriveRoomEmoticonHealthInput): RoomEmoticonHealth {
  if (isOrphaned) return "Orphaned";
  if (emoticon.missing_sidecar || !emoticon.emoji_id || !emoticon.sha256) return "MissingMetadata";
  if (hasActiveRepairRequest) return "RepairRequested";

  const resolvedDiagnostics = normalizeDiagnostics(emoticon, diagnostics);
  const hasLocalVerifiedCopy = emoticon.has_local_verified_copy || resolvedDiagnostics.has_local_verified_copy;
  if (resolvedDiagnostics.last_fetch_failed_at !== null) return "Stale";
  if (hasLocalVerifiedCopy) return "Cached";
  if (
    resolvedDiagnostics.last_validated_url !== null
    && [emoticon.local_url, emoticon.repair_url, emoticon.url].includes(resolvedDiagnostics.last_validated_url)
  ) {
    return "Healthy";
  }
  if (emoticon.repair_url) return "Healthy";
  return "AtRisk";
}

export function roomEmoticonHealthLabel(health: RoomEmoticonHealth, t: TFunction): string {
  switch (health) {
    case "RepairRequested":
      return t("roomEmoticons.health.repairRequested.label", { defaultValue: "Repair requested" });
    case "Stale":
      return t("roomEmoticons.health.stale.label", { defaultValue: "Couldn’t verify" });
    case "Orphaned":
      return t("roomEmoticons.health.orphaned.label", { defaultValue: "Unmatched record" });
    case "MissingMetadata":
      return t("roomEmoticons.health.missingMetadata.label", { defaultValue: "Missing repair information" });
    case "Cached":
      return t("roomEmoticons.health.cached.label", { defaultValue: "Saved on this device" });
    case "Healthy":
      return t("roomEmoticons.health.healthy.label", { defaultValue: "Healthy" });
    case "AtRisk":
      return t("roomEmoticons.health.atRisk.label", { defaultValue: "At risk" });
  }
}

export function describeRoomEmoticonHealth(
  health: RoomEmoticonHealth,
  emoticon: Emoticon,
  t: TFunction,
  diagnostics?: Partial<RoomEmoticonDiagnostics> | null,
): string {
  const resolvedDiagnostics = normalizeDiagnostics(emoticon, diagnostics);
  switch (health) {
    case "RepairRequested":
      return t("roomEmoticons.health.repairRequested.description", { defaultValue: "A repair request is open for this emoji." });
    case "Stale":
      return t("roomEmoticons.health.stale.description", {
        defaultValue: "This device couldn’t download or verify this emoji recently.",
      });
    case "Orphaned":
      return t("roomEmoticons.health.orphaned.description", {
        defaultValue: "The repair record no longer matches an emoji in this room’s pack.",
      });
    case "MissingMetadata":
      return t("roomEmoticons.health.missingMetadata.description", { defaultValue: "This emoji has no repair record yet." });
    case "Cached":
      return t("roomEmoticons.health.cached.description", { defaultValue: "This device has a verified copy of this emoji." });
    case "Healthy":
      return t("roomEmoticons.health.healthy.description", {
        defaultValue: "This emoji has repair information and an image location Tungstn can use.",
      });
    case "AtRisk":
      return resolvedDiagnostics.last_validated_url
        ? t("roomEmoticons.health.atRisk.lastVerified", {
            defaultValue: "This emoji has a repair record, but there is no verified local copy or repair location. Last verified image: {{url}}",
            url: resolvedDiagnostics.last_validated_url,
          })
        : t("roomEmoticons.health.atRisk.description", {
            defaultValue: "This emoji has a repair record, but there is no verified local copy or repair location.",
          });
  }
}

export function buildRoomEmoticonHealthSummary(
  emoticons: Emoticon[],
  repairRequestByEmojiId: ReadonlyMap<string, unknown>,
  orphanedEmojiIds: ReadonlySet<string>,
): Record<RoomEmoticonHealth, number> {
  const summary = Object.fromEntries(
    ROOM_EMOTICON_HEALTH_ORDER.map((health) => [health, 0]),
  ) as Record<RoomEmoticonHealth, number>;

  for (const emoticon of emoticons) {
    const health = deriveRoomEmoticonHealth({
      emoticon,
      diagnostics: null,
      hasActiveRepairRequest: emoticon.emoji_id ? repairRequestByEmojiId.has(emoticon.emoji_id) : false,
      isOrphaned: emoticon.emoji_id ? orphanedEmojiIds.has(emoticon.emoji_id) : false,
    });
    summary[health] += 1;
  }

  return summary;
}
