import { soundboardFavoriteCommandIds } from "@/core/commands/ids";
import {
  parseSystemShortcutSettings,
  systemShortcutIsActive,
} from "@/core/shortcuts/system-shortcut-preferences";
import type {
  AccountSoundboardState,
  RoomSoundboardState,
  SoundboardFavoriteRef,
  SoundboardPickerCatalog,
  SoundboardPickerRoomKind,
  SoundboardPickerSection,
  SoundboardPickerSectionKind,
  SoundboardPickerSound,
} from "@/core/types";
import { filterByFuzzyQuery } from "@/shared/fuzzy-filter";

export const SOUNDBOARD_GRID_COLUMNS = 3;
export const FAVORITES_SECTION_ID = "favorites";
export const SEARCH_SECTION_ID = "search";
const BOTTOM_SNAP_THRESHOLD_PX = 4;
const SCROLL_TOP_PROBE_OFFSET_PX = 8;

export type SoundboardPickerVisualSectionKind =
  | "favorites"
  | SoundboardPickerSectionKind;

export interface SoundboardPickerSoundEntry {
  key: string;
  sound: SoundboardPickerSound;
  displayName: string;
  packName: string;
  roomName: string;
  spaceName: string;
}

export interface SoundboardMiniRailItem {
  id: string;
  kind: SoundboardPickerVisualSectionKind;
  displayName: string;
  avatarUrl: string | null;
  sourceId: string | null;
  rowIndex: number;
}

export type SoundboardPickerRow =
  | {
      kind: "section-header";
      key: string;
      sectionId: string;
      sectionKind: SoundboardPickerVisualSectionKind;
      displayName: string;
      avatarUrl: string | null;
      sourceId: string | null;
      roomKind: SoundboardPickerRoomKind | null;
      isEncrypted: boolean;
      isActiveContext: boolean;
      isCollapsed: boolean;
      soundCount: number;
      isFirstSection: boolean;
    }
  | {
      kind: "room-subheader";
      key: string;
      sectionId: string;
      roomId: string;
      displayName: string;
      avatarUrl: string | null;
      roomKind: SoundboardPickerRoomKind;
      isActiveRoom: boolean;
      isEncrypted: boolean;
      soundCount: number;
    }
  | {
      kind: "sound-grid-row";
      key: string;
      sectionId: string;
      sectionKind: SoundboardPickerVisualSectionKind | "search";
      entries: SoundboardPickerSoundEntry[];
      showFavoriteSlotBadge: boolean;
    };

export interface SoundboardPickerModel {
  rows: SoundboardPickerRow[];
  railItems: SoundboardMiniRailItem[];
  allEntries: SoundboardPickerSoundEntry[];
  activeContextEntries: SoundboardPickerSoundEntry[];
  favoriteEntries: SoundboardPickerSoundEntry[];
  favoriteSet: Set<string>;
  favoriteSlotByKey: Map<string, number>;
  isSearching: boolean;
}

export interface BuildSoundboardPickerModelParams {
  catalog: SoundboardPickerCatalog | undefined;
  activeRoomId: string;
  favorites: readonly SoundboardFavoriteRef[];
  maxFavoriteSlots?: number;
  collapsedSectionIds: ReadonlySet<string>;
  searchQuery: string;
  favoritesLabel: string;
  personalLabel?: string;
}

interface NormalizedRoomGroup {
  roomId: string;
  displayName: string;
  avatarUrl: string | null;
  roomKind: SoundboardPickerRoomKind;
  isActiveRoom: boolean;
  isEncrypted: boolean;
  entries: SoundboardPickerSoundEntry[];
}

interface NormalizedSection {
  id: string;
  kind: SoundboardPickerVisualSectionKind;
  displayName: string;
  avatarUrl: string | null;
  sourceId: string | null;
  roomKind: SoundboardPickerRoomKind | null;
  isEncrypted: boolean;
  isActiveContext: boolean;
  directEntries: SoundboardPickerSoundEntry[];
  rooms: NormalizedRoomGroup[];
  soundCount: number;
}

export function soundboardFavoriteRefKey(ref: SoundboardFavoriteRef): string {
  return `${ref.room_id}::${ref.pack_key}::${ref.shortcode}`;
}

export function soundboardPickerSoundKey(sound: SoundboardPickerSound): string {
  return `${sound.room_id}::${sound.pack_key}::${sound.item.shortcode}`;
}

export function collectPickerPredecodeSounds(
  catalog: SoundboardPickerCatalog | undefined,
  activeRoomId: string,
  favorites: readonly SoundboardFavoriteRef[],
  limit: number,
): SoundboardPickerSound[] {
  if (!catalog || limit <= 0) return [];
  const allByKey = new Map<string, SoundboardPickerSound>();
  const activeContextSounds: SoundboardPickerSound[] = [];
  const allSounds: SoundboardPickerSound[] = [];

  for (const section of catalog.sections) {
    for (const sound of section.sounds) {
      if (!isSoundEligibleForRoom(sound, activeRoomId)) continue;
      const key = soundboardPickerSoundKey(sound);
      if (!allByKey.has(key)) {
        allByKey.set(key, sound);
        allSounds.push(sound);
      }
      if (section.is_active_context) activeContextSounds.push(sound);
    }
    for (const roomGroup of section.rooms) {
      for (const sound of roomGroup.sounds) {
        if (!isSoundEligibleForRoom(sound, activeRoomId)) continue;
        const key = soundboardPickerSoundKey(sound);
        if (!allByKey.has(key)) {
          allByKey.set(key, sound);
          allSounds.push(sound);
        }
        if (section.is_active_context || roomGroup.is_active_room) {
          activeContextSounds.push(sound);
        }
      }
    }
  }

  const favoriteSounds: SoundboardPickerSound[] = [];
  for (const ref of favorites) {
    const match = allByKey.get(soundboardFavoriteRefKey(ref));
    if (match) favoriteSounds.push(match);
  }

  const selected: SoundboardPickerSound[] = [];
  const seenMxc = new Set<string>();
  for (const sound of [...activeContextSounds, ...favoriteSounds, ...allSounds]) {
    if (selected.length >= limit) break;
    if (seenMxc.has(sound.item.url)) continue;
    seenMxc.add(sound.item.url);
    selected.push(sound);
  }
  return selected;
}

export function chunkSoundsIntoRows(
  entries: readonly SoundboardPickerSoundEntry[],
  columns: number = SOUNDBOARD_GRID_COLUMNS,
): SoundboardPickerSoundEntry[][] {
  const safeColumns = Math.max(1, Math.floor(columns));
  const chunks: SoundboardPickerSoundEntry[][] = [];
  for (let index = 0; index < entries.length; index += safeColumns) {
    chunks.push(entries.slice(index, index + safeColumns));
  }
  return chunks;
}

function isSoundEligibleForRoom(
  sound: SoundboardPickerSound,
  activeRoomId: string,
): boolean {
  // Defense-in-depth: strict-E2EE clips are strictly room-only.
  return !(sound.item.has_encrypted_file && sound.room_id !== activeRoomId);
}

function toSoundEntry(
  sound: SoundboardPickerSound,
  roomName: string,
  spaceName: string,
): SoundboardPickerSoundEntry {
  return {
    key: soundboardPickerSoundKey(sound),
    sound,
    displayName: sound.item.body?.trim() || sound.item.shortcode,
    packName: sound.pack_display_name?.trim() || sound.pack_key,
    roomName,
    spaceName,
  };
}

function normalizeSection(
  section: SoundboardPickerSection,
  activeRoomId: string,
  personalLabel?: string,
): NormalizedSection | null {
  const spaceName = section.kind === "space" ? section.display_name : "";
  const directRoomName = section.kind === "room" ? section.display_name : "";
  const displayName =
    section.kind === "personal" && personalLabel?.trim()
      ? personalLabel
      : section.display_name;

  const directEntries: SoundboardPickerSoundEntry[] = [];
  for (const sound of section.sounds) {
    if (!isSoundEligibleForRoom(sound, activeRoomId)) continue;
    directEntries.push(toSoundEntry(sound, directRoomName, spaceName));
  }

  const rooms: NormalizedRoomGroup[] = [];
  let roomSoundTotal = 0;
  for (const roomGroup of section.rooms) {
    const groupEntries: SoundboardPickerSoundEntry[] = [];
    for (const sound of roomGroup.sounds) {
      if (!isSoundEligibleForRoom(sound, activeRoomId)) continue;
      groupEntries.push(toSoundEntry(sound, roomGroup.display_name, spaceName));
    }
    if (groupEntries.length === 0) continue;
    roomSoundTotal += groupEntries.length;
    rooms.push({
      roomId: roomGroup.room_id,
      displayName: roomGroup.display_name,
      avatarUrl: roomGroup.avatar_url ?? null,
      roomKind: roomGroup.room_kind,
      isActiveRoom: roomGroup.is_active_room,
      isEncrypted: roomGroup.is_encrypted,
      entries: groupEntries,
    });
  }

  const soundCount = directEntries.length + roomSoundTotal;
  if (soundCount === 0) {
    return null;
  }

  return {
    id: section.id,
    kind: section.kind,
    displayName,
    avatarUrl: section.avatar_url ?? null,
    sourceId: section.source_id ?? null,
    roomKind: section.room_kind ?? null,
    isEncrypted: section.is_encrypted,
    isActiveContext: section.is_active_context,
    directEntries,
    rooms,
    soundCount,
  };
}

export function buildSoundboardPickerModel({
  catalog,
  activeRoomId,
  favorites,
  maxFavoriteSlots = 8,
  collapsedSectionIds,
  searchQuery,
  favoritesLabel,
  personalLabel,
}: BuildSoundboardPickerModelParams): SoundboardPickerModel {
  const favoriteSet = new Set<string>();
  const favoriteSlotByKey = new Map<string, number>();

  for (let index = 0; index < favorites.length; index += 1) {
    const ref = favorites[index];
    if (!ref) continue;
    const key = soundboardFavoriteRefKey(ref);
    favoriteSet.add(key);
    if (index < maxFavoriteSlots && !favoriteSlotByKey.has(key)) {
      favoriteSlotByKey.set(key, index + 1);
    }
  }

  const normalizedSections: NormalizedSection[] = [];
  const allEntriesByKey = new Map<string, SoundboardPickerSoundEntry>();
  const activeContextByKey = new Map<string, SoundboardPickerSoundEntry>();

  for (const section of catalog?.sections ?? []) {
    const normalized = normalizeSection(section, activeRoomId, personalLabel);
    if (!normalized) continue;
    normalizedSections.push(normalized);

    for (const entry of normalized.directEntries) {
      if (!allEntriesByKey.has(entry.key)) {
        allEntriesByKey.set(entry.key, entry);
      }
      if (normalized.isActiveContext && !activeContextByKey.has(entry.key)) {
        activeContextByKey.set(entry.key, entry);
      }
    }
    for (const roomGroup of normalized.rooms) {
      for (const entry of roomGroup.entries) {
        if (!allEntriesByKey.has(entry.key)) {
          allEntriesByKey.set(entry.key, entry);
        }
        if (
          (normalized.isActiveContext || roomGroup.isActiveRoom)
          && !activeContextByKey.has(entry.key)
        ) {
          activeContextByKey.set(entry.key, entry);
        }
      }
    }
  }

  const allEntries = Array.from(allEntriesByKey.values());
  const activeContextEntries = Array.from(activeContextByKey.values());

  const favoriteEntries: SoundboardPickerSoundEntry[] = [];
  const seenFavorites = new Set<string>();
  for (const ref of favorites) {
    const key = soundboardFavoriteRefKey(ref);
    if (seenFavorites.has(key)) continue;
    const match = allEntriesByKey.get(key);
    if (!match) continue;
    seenFavorites.add(key);
    favoriteEntries.push(match);
  }

  const trimmedQuery = searchQuery.trim();
  const isSearching = trimmedQuery.length > 0;

  if (isSearching) {
    const matched = filterByFuzzyQuery(allEntries, trimmedQuery, (entry) => [
      entry.displayName,
      entry.sound.item.shortcode,
      entry.sound.item.emoji ?? "",
      entry.packName,
      entry.roomName,
      entry.spaceName,
    ]);
    const chunks = chunkSoundsIntoRows(matched, SOUNDBOARD_GRID_COLUMNS);
    const searchRows: SoundboardPickerRow[] = chunks.map((entries, chunkIndex) => ({
      kind: "sound-grid-row",
      key: `search:row:${chunkIndex}`,
      sectionId: SEARCH_SECTION_ID,
      sectionKind: "search",
      entries,
      showFavoriteSlotBadge: false,
    }));

    return {
      rows: searchRows,
      railItems: [],
      allEntries,
      activeContextEntries,
      favoriteEntries,
      favoriteSet,
      favoriteSlotByKey,
      isSearching: true,
    };
  }

  const visualSections: NormalizedSection[] = [];
  if (favoriteEntries.length > 0) {
    visualSections.push({
      id: FAVORITES_SECTION_ID,
      kind: "favorites",
      displayName: favoritesLabel,
      avatarUrl: null,
      sourceId: null,
      roomKind: null,
      isEncrypted: false,
      isActiveContext: false,
      directEntries: favoriteEntries,
      rooms: [],
      soundCount: favoriteEntries.length,
    });
  }
  visualSections.push(...normalizedSections);

  const rows: SoundboardPickerRow[] = [];
  const railItems: SoundboardMiniRailItem[] = [];

  for (let sectionIndex = 0; sectionIndex < visualSections.length; sectionIndex += 1) {
    const section = visualSections[sectionIndex]!;
    const isCollapsed = collapsedSectionIds.has(section.id);
    const headerRowIndex = rows.length;

    railItems.push({
      id: section.id,
      kind: section.kind,
      displayName: section.displayName,
      avatarUrl: section.avatarUrl,
      sourceId: section.sourceId,
      rowIndex: headerRowIndex,
    });

    rows.push({
      kind: "section-header",
      key: `section:${section.id}`,
      sectionId: section.id,
      sectionKind: section.kind,
      displayName: section.displayName,
      avatarUrl: section.avatarUrl,
      sourceId: section.sourceId,
      roomKind: section.roomKind,
      isEncrypted: section.isEncrypted,
      isActiveContext: section.isActiveContext,
      isCollapsed,
      soundCount: section.soundCount,
      isFirstSection: sectionIndex === 0,
    });

    if (isCollapsed) {
      continue;
    }

    const showFavoriteSlotBadge = section.kind === "favorites";
    if (section.directEntries.length > 0) {
      const directChunks = chunkSoundsIntoRows(
        section.directEntries,
        SOUNDBOARD_GRID_COLUMNS,
      );
      for (let chunkIndex = 0; chunkIndex < directChunks.length; chunkIndex += 1) {
        rows.push({
          kind: "sound-grid-row",
          key: `grid:${section.id}:root:${chunkIndex}`,
          sectionId: section.id,
          sectionKind: section.kind,
          entries: directChunks[chunkIndex]!,
          showFavoriteSlotBadge,
        });
      }
    }

    for (const roomGroup of section.rooms) {
      rows.push({
        kind: "room-subheader",
        key: `room:${section.id}:${roomGroup.roomId}`,
        sectionId: section.id,
        roomId: roomGroup.roomId,
        displayName: roomGroup.displayName,
        avatarUrl: roomGroup.avatarUrl,
        roomKind: roomGroup.roomKind,
        isActiveRoom: roomGroup.isActiveRoom,
        isEncrypted: roomGroup.isEncrypted,
        soundCount: roomGroup.entries.length,
      });

      const roomChunks = chunkSoundsIntoRows(
        roomGroup.entries,
        SOUNDBOARD_GRID_COLUMNS,
      );
      for (let chunkIndex = 0; chunkIndex < roomChunks.length; chunkIndex += 1) {
        rows.push({
          kind: "sound-grid-row",
          key: `grid:${section.id}:${roomGroup.roomId}:${chunkIndex}`,
          sectionId: section.id,
          sectionKind: section.kind,
          entries: roomChunks[chunkIndex]!,
          showFavoriteSlotBadge: false,
        });
      }
    }
  }

  return {
    rows,
    railItems,
    allEntries,
    activeContextEntries,
    favoriteEntries,
    favoriteSet,
    favoriteSlotByKey,
    isSearching: false,
  };
}

export function resolveFavoriteSlotShortcutMap(
  systemShortcutsJson: string,
): Map<number, string> {
  const parsed = parseSystemShortcutSettings(systemShortcutsJson);
  const byCommand = new Map(parsed.map((setting) => [setting.commandId, setting]));
  const map = new Map<number, string>();
  soundboardFavoriteCommandIds.forEach((commandId, index) => {
    const setting = byCommand.get(commandId);
    if (setting && systemShortcutIsActive(setting) && setting.preferredTrigger) {
      map.set(index + 1, setting.preferredTrigger);
    }
  });
  return map;
}

export function resolveScrollActiveSectionId(params: {
  offset: number;
  scrollSize: number;
  viewportSize: number;
  findItemIndex: (offset: number) => number;
  rows: readonly SoundboardPickerRow[];
  railItems: readonly SoundboardMiniRailItem[];
}): string | null {
  const { offset, scrollSize, viewportSize, findItemIndex, rows, railItems } = params;
  if (rows.length === 0 || railItems.length === 0) return null;
  const maxScroll = Math.max(0, scrollSize - viewportSize);
  const bottomSnapThreshold =
    maxScroll > BOTTOM_SNAP_THRESHOLD_PX * 2 ? BOTTOM_SNAP_THRESHOLD_PX : 0.5;
  if (
    offset > 0
    && maxScroll > 0
    && offset >= maxScroll - bottomSnapThreshold
  ) {
    return railItems[railItems.length - 1]?.id ?? null;
  }
  const rawIndex = findItemIndex(offset + SCROLL_TOP_PROBE_OFFSET_PX);
  const clampedIndex = Math.max(0, Math.min(rawIndex, rows.length - 1));
  const row = rows[clampedIndex];
  if (row && row.sectionId !== SEARCH_SECTION_ID) {
    return row.sectionId;
  }
  return null;
}

export function resolveUploadTargetInfo(params: {
  roomState: RoomSoundboardState | undefined;
  accountState: AccountSoundboardState | undefined;
  roomPackFallbackName: string;
  personalPackFallbackName: string;
}): {
  editableRoomPackKey: string | null;
  firstPersonalPackKey: string | null;
  targetPackName: string;
  existingShortcodes: string[];
  scope: "room" | "personal";
  isEncryptedRoom: boolean;
} {
  const { roomState, accountState, roomPackFallbackName, personalPackFallbackName } = params;
  const editableRoomPack = roomState?.packs.find((pack) => pack.can_edit) ?? null;
  const firstPersonalPack = accountState?.personal_packs[0] ?? null;
  const useRoomScope = Boolean(editableRoomPack || roomState?.can_edit);

  let targetPackName = personalPackFallbackName;
  if (editableRoomPack) {
    targetPackName = editableRoomPack.display_name || editableRoomPack.pack_key || roomPackFallbackName;
  } else if (roomState?.can_edit) {
    targetPackName = roomPackFallbackName;
  } else if (firstPersonalPack) {
    targetPackName = firstPersonalPack.display_name || firstPersonalPack.pack_key || personalPackFallbackName;
  }

  let existingShortcodes: string[] = [];
  if (editableRoomPack) {
    existingShortcodes = editableRoomPack.sounds.map((s) => s.shortcode);
  } else if (firstPersonalPack && !roomState?.can_edit) {
    existingShortcodes = firstPersonalPack.sounds.map((s) => s.shortcode);
  }

  return {
    editableRoomPackKey: editableRoomPack?.pack_key ?? null,
    firstPersonalPackKey: firstPersonalPack?.pack_key ?? null,
    targetPackName,
    existingShortcodes,
    scope: useRoomScope ? "room" : "personal",
    isEncryptedRoom: useRoomScope && roomState?.is_encrypted_room === true,
  };
}
