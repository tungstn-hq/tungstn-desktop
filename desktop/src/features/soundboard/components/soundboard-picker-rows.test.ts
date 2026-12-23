import { describe, expect, it } from "vitest";
import type {
  SoundboardItem,
  SoundboardPickerCatalog,
  SoundboardPickerRoomGroup,
  SoundboardPickerSection,
  SoundboardPickerSound,
} from "@/core/types";
import {
  buildSoundboardPickerModel,
  chunkSoundsIntoRows,
  FAVORITES_SECTION_ID,
  resolveScrollActiveSectionId,
  SEARCH_SECTION_ID,
  soundboardPickerSoundKey,
} from "./soundboard-picker-rows";

const ACTIVE_ROOM_ID = "!voice:example.org";

function makeItem(overrides: Partial<SoundboardItem> = {}): SoundboardItem {
  return {
    shortcode: "airhorn",
    body: "Airhorn",
    url: "mxc://example.org/airhorn",
    emoji: "🎺",
    emoji_url: null,
    volume: 1.0,
    sha256: null,
    duration_ms: 1200,
    size: 4096,
    mimetype: "audio/ogg",
    has_encrypted_file: false,
    ...overrides,
  };
}

function makeSound(
  overrides: Partial<SoundboardPickerSound> = {},
  itemOverrides: Partial<SoundboardItem> = {},
): SoundboardPickerSound {
  return {
    room_id: ACTIVE_ROOM_ID,
    pack_key: "default",
    pack_display_name: "Room Pack",
    scope: "room",
    is_external: false,
    item: makeItem(itemOverrides),
    ...overrides,
  };
}

function makeRoomGroup(
  overrides: Partial<SoundboardPickerRoomGroup> = {},
): SoundboardPickerRoomGroup {
  return {
    room_id: ACTIVE_ROOM_ID,
    display_name: "Voice Lounge",
    avatar_url: null,
    room_kind: "voice",
    is_active_room: true,
    is_encrypted: false,
    sounds: [],
    ...overrides,
  };
}

function makeSection(
  overrides: Partial<SoundboardPickerSection> = {},
): SoundboardPickerSection {
  return {
    id: "space:!space:example.org",
    kind: "space",
    display_name: "Gaming Space",
    avatar_url: "mxc://example.org/space-avatar",
    source_id: "!space:example.org",
    room_kind: "space",
    is_active_context: true,
    is_encrypted: false,
    sounds: [],
    rooms: [],
    ...overrides,
  };
}

describe("soundboard-picker-rows", () => {
  it("chunks entries into 3-column rows preserving trailing partial rows", () => {
    const entries = [1, 2, 3, 4, 5].map((index) => {
      const sound = makeSound({}, { shortcode: `s${index}`, body: `Sound ${index}` });
      return {
        key: soundboardPickerSoundKey(sound),
        sound,
        displayName: `Sound ${index}`,
        packName: "Pack",
        roomName: "Room",
        spaceName: "",
      };
    });

    expect(chunkSoundsIntoRows([])).toEqual([]);
    const chunks = chunkSoundsIntoRows(entries);
    expect(chunks).toHaveLength(2);
    expect(chunks[0]?.map((e) => e.displayName)).toEqual([
      "Sound 1",
      "Sound 2",
      "Sound 3",
    ]);
    expect(chunks[1]?.map((e) => e.displayName)).toEqual([
      "Sound 4",
      "Sound 5",
    ]);
  });

  it("flattens Space sections with direct sounds + child room sub-headings, standalone rooms, personal, Favorites top, and Built-in bottom", () => {
    const spaceDirectSound = makeSound(
      {
        room_id: "!space:example.org",
        pack_key: "space_pack",
        pack_display_name: "Space Pack",
        scope: "parent_space",
        is_external: false,
      },
      { shortcode: "fanfare", body: "Fanfare", emoji: "🎉" },
    );
    const roomSounds = [1, 2, 3, 4].map((index) =>
      makeSound(
        { room_id: ACTIVE_ROOM_ID, pack_key: "default" },
        {
          shortcode: `clip_${index}`,
          body: `Clip ${index}`,
          url: `mxc://example.org/clip_${index}`,
        },
      ),
    );
    const standaloneRoomSound = makeSound(
      {
        room_id: "!other-room:example.org",
        pack_key: "default",
        pack_display_name: "Other Pack",
        scope: "room",
        is_external: true,
      },
      { shortcode: "bell", body: "Bell", emoji: "🔔", url: "mxc://example.org/bell" },
    );
    const personalSound = makeSound(
      {
        room_id: "!vault:example.org",
        pack_key: "personal",
        pack_display_name: "My Sounds",
        scope: "personal",
        is_external: true,
      },
      { shortcode: "clap", body: "Golf Clap", emoji: "👏", url: "mxc://example.org/clap" },
    );
    const builtinSound = makeSound(
      {
        room_id: "!builtin:tungstn.invalid",
        pack_key: "tungstn",
        pack_display_name: "Tungstn",
        scope: "built_in",
        is_external: true,
      },
      { shortcode: "quack", body: "Quack", emoji: "🦆", url: "mxc://builtin.tungstn.invalid/quack" },
    );

    const catalog: SoundboardPickerCatalog = {
      room_id: ACTIVE_ROOM_ID,
      sections: [
        makeSection({
          id: "space:!space:example.org",
          kind: "space",
          display_name: "Gaming Space",
          sounds: [spaceDirectSound],
          rooms: [
            makeRoomGroup({
              room_id: ACTIVE_ROOM_ID,
              display_name: "Voice Lounge",
              sounds: roomSounds,
            }),
          ],
        }),
        makeSection({
          id: "room:!other-room:example.org",
          kind: "room",
          display_name: "Standalone Tavern",
          source_id: "!other-room:example.org",
          avatar_url: null,
          room_kind: "text",
          is_active_context: false,
          sounds: [standaloneRoomSound],
          rooms: [],
        }),
        makeSection({
          id: "personal",
          kind: "personal",
          display_name: "Personal",
          source_id: null,
          avatar_url: null,
          room_kind: null,
          is_active_context: false,
          sounds: [personalSound],
          rooms: [],
        }),
        makeSection({
          id: "built_in:tungstn",
          kind: "built_in",
          display_name: "Tungstn",
          source_id: null,
          avatar_url: null,
          room_kind: null,
          is_active_context: false,
          sounds: [builtinSound],
          rooms: [],
        }),
      ],
    };

    const model = buildSoundboardPickerModel({
      catalog,
      activeRoomId: ACTIVE_ROOM_ID,
      favorites: [
        // Slot #1 doesn't exist in catalog -> slot #2 must retain index 2!
        { room_id: "!missing:example.org", pack_key: "missing", shortcode: "gone" },
        { room_id: "!vault:example.org", pack_key: "personal", shortcode: "clap" },
        // Duplicate ref is ignored.
        { room_id: "!vault:example.org", pack_key: "personal", shortcode: "clap" },
      ],
      collapsedSectionIds: new Set(),
      searchQuery: "",
      favoritesLabel: "Favorites",
    });

    expect(model.isSearching).toBe(false);
    expect(model.railItems.map((item) => [item.id, item.kind, item.rowIndex])).toEqual([
      [FAVORITES_SECTION_ID, "favorites", 0],
      ["space:!space:example.org", "space", 2],
      ["room:!other-room:example.org", "room", 7],
      ["personal", "personal", 9],
      ["built_in:tungstn", "built_in", 11],
    ]);

    expect(model.rows.map((row) => row.kind)).toEqual([
      "section-header", // 0: Favorites
      "sound-grid-row", // 1: [Golf Clap]
      "section-header", // 2: Gaming Space
      "sound-grid-row", // 3: [Fanfare]
      "room-subheader", // 4: Voice Lounge
      "sound-grid-row", // 5: [Clip 1, Clip 2, Clip 3]
      "sound-grid-row", // 6: [Clip 4]
      "section-header", // 7: Standalone Tavern
      "sound-grid-row", // 8: [Bell]
      "section-header", // 9: Personal
      "sound-grid-row", // 10: [Golf Clap]
      "section-header", // 11: Tungstn
      "sound-grid-row", // 12: [Quack]
    ]);

    const favGridRow = model.rows[1];
    expect(favGridRow?.kind).toBe("sound-grid-row");
    if (favGridRow?.kind === "sound-grid-row") {
      expect(favGridRow.showFavoriteSlotBadge).toBe(true);
      expect(favGridRow.entries.map((e) => e.displayName)).toEqual(["Golf Clap"]);
    }
    expect(
      model.favoriteSlotByKey.get("!vault:example.org::personal::clap"),
    ).toBe(2);

    const personalGridRow = model.rows[10];
    if (personalGridRow?.kind === "sound-grid-row") {
      expect(personalGridRow.showFavoriteSlotBadge).toBe(false);
    }
  });

  it("omits the Favorites section when zero favorited sounds match eligible catalog sounds", () => {
    const catalog: SoundboardPickerCatalog = {
      room_id: ACTIVE_ROOM_ID,
      sections: [
        makeSection({
          id: "built_in:tungstn",
          kind: "built_in",
          display_name: "Tungstn",
          sounds: [
            makeSound(
              { room_id: "!builtin:tungstn.invalid", pack_key: "tungstn", scope: "built_in", is_external: true },
              { shortcode: "quack", body: "Quack" },
            ),
          ],
          rooms: [],
        }),
      ],
    };

    const model = buildSoundboardPickerModel({
      catalog,
      activeRoomId: ACTIVE_ROOM_ID,
      favorites: [{ room_id: "!gone:example.org", pack_key: "x", shortcode: "nope" }],
      collapsedSectionIds: new Set(),
      searchQuery: "",
      favoritesLabel: "Favorites",
    });

    expect(model.railItems.map((item) => item.id)).toEqual(["built_in:tungstn"]);
    expect(model.rows[0]?.kind).toBe("section-header");
    expect(model.rows[0]?.sectionId).toBe("built_in:tungstn");
  });

  it("collapses sections while keeping headers and accurate downstream rail row indexes", () => {
    const catalog: SoundboardPickerCatalog = {
      room_id: ACTIVE_ROOM_ID,
      sections: [
        makeSection({
          id: "space:!space:example.org",
          kind: "space",
          display_name: "Space",
          rooms: [
            makeRoomGroup({
              room_id: ACTIVE_ROOM_ID,
              display_name: "Voice",
              sounds: [makeSound({}, { shortcode: "a", body: "Alpha" })],
            }),
          ],
        }),
        makeSection({
          id: "built_in:tungstn",
          kind: "built_in",
          display_name: "Tungstn",
          sounds: [
            makeSound(
              { room_id: "!builtin:tungstn.invalid", pack_key: "tungstn", scope: "built_in", is_external: true },
              { shortcode: "quack", body: "Quack" },
            ),
          ],
          rooms: [],
        }),
      ],
    };

    const model = buildSoundboardPickerModel({
      catalog,
      activeRoomId: ACTIVE_ROOM_ID,
      favorites: [],
      collapsedSectionIds: new Set(["space:!space:example.org"]),
      searchQuery: "",
      favoritesLabel: "Favorites",
    });

    expect(model.rows.map((r) => [r.kind, r.sectionId])).toEqual([
      ["section-header", "space:!space:example.org"],
      ["section-header", "built_in:tungstn"],
      ["sound-grid-row", "built_in:tungstn"],
    ]);
    expect(model.rows[0]?.kind === "section-header" && model.rows[0].isCollapsed).toBe(true);
    expect(model.railItems.map((item) => [item.id, item.rowIndex])).toEqual([
      ["space:!space:example.org", 0],
      ["built_in:tungstn", 1],
    ]);
  });

  it("filters cross-room encrypted clips defensively while preserving active-room encrypted clips", () => {
    const catalog: SoundboardPickerCatalog = {
      room_id: ACTIVE_ROOM_ID,
      sections: [
        makeSection({
          id: "room:!voice:example.org",
          kind: "room",
          display_name: "Voice",
          sounds: [
            makeSound(
              { room_id: ACTIVE_ROOM_ID },
              { shortcode: "local_sec", body: "Local Secret", has_encrypted_file: true },
            ),
            makeSound(
              { room_id: "!other:example.org", is_external: true },
              { shortcode: "foreign_sec", body: "Foreign Secret", has_encrypted_file: true },
            ),
          ],
          rooms: [],
        }),
      ],
    };

    const model = buildSoundboardPickerModel({
      catalog,
      activeRoomId: ACTIVE_ROOM_ID,
      favorites: [],
      collapsedSectionIds: new Set(),
      searchQuery: "",
      favoritesLabel: "Favorites",
    });

    expect(model.allEntries.map((entry) => entry.displayName)).toEqual([
      "Local Secret",
    ]);
  });

  it("performs fuzzy search across display name, shortcode, emoji, pack name, room name, and space name and hides rail", () => {
    const catalog: SoundboardPickerCatalog = {
      room_id: ACTIVE_ROOM_ID,
      sections: [
        makeSection({
          id: "space:!space:example.org",
          kind: "space",
          display_name: "Arcade Space",
          rooms: [
            makeRoomGroup({
              room_id: ACTIVE_ROOM_ID,
              display_name: "Pinball Voice",
              sounds: [
                makeSound(
                  { pack_display_name: "Retro Pack" },
                  { shortcode: "coin_drop", body: "Extra Life", emoji: "🪙" },
                ),
              ],
            }),
          ],
        }),
        makeSection({
          id: "built_in:tungstn",
          kind: "built_in",
          display_name: "Tungstn",
          sounds: [
            makeSound(
              {
                room_id: "!builtin:tungstn.invalid",
                pack_key: "tungstn",
                pack_display_name: "Default Effects",
                scope: "built_in",
                is_external: true,
              },
              { shortcode: "quack", body: "Duck Quack", emoji: "🦆" },
            ),
          ],
          rooms: [],
        }),
      ],
    };

    const searchQueries = [
      ["Extra", ["Extra Life"]], // display name
      ["coin_dr", ["Extra Life"]], // shortcode
      ["🦆", ["Duck Quack"]], // emoji
      ["Retro", ["Extra Life"]], // pack name
      ["Pinball", ["Extra Life"]], // room name
      ["Arcade", ["Extra Life"]], // space name
    ] as const;

    for (const [query, expectedNames] of searchQueries) {
      const model = buildSoundboardPickerModel({
        catalog,
        activeRoomId: ACTIVE_ROOM_ID,
        favorites: [],
        collapsedSectionIds: new Set(),
        searchQuery: query,
        favoritesLabel: "Favorites",
      });
      expect(model.isSearching).toBe(true);
      expect(model.railItems).toEqual([]);
      expect(model.rows).toHaveLength(1);
      const row = model.rows[0];
      expect(row?.kind).toBe("sound-grid-row");
      if (row?.kind === "sound-grid-row") {
        expect(row.sectionId).toBe(SEARCH_SECTION_ID);
        expect(row.showFavoriteSlotBadge).toBe(false);
        expect(row.entries.map((entry) => entry.displayName)).toEqual(expectedNames);
      }
    }
  });

  it("localizes personal section heading and rail label when personalLabel is provided", () => {
    const catalog: SoundboardPickerCatalog = {
      room_id: ACTIVE_ROOM_ID,
      sections: [
        makeSection({
          id: "personal",
          kind: "personal",
          display_name: "Personal",
          sounds: [
            makeSound(
              { room_id: "!vault:example.org", scope: "personal", is_external: true },
              { shortcode: "mine", body: "Mine" },
            ),
          ],
          rooms: [],
        }),
      ],
    };

    const model = buildSoundboardPickerModel({
      catalog,
      activeRoomId: ACTIVE_ROOM_ID,
      favorites: [],
      collapsedSectionIds: new Set(),
      searchQuery: "",
      favoritesLabel: "Favoriten",
      personalLabel: "Persönlich",
    });

    expect(model.railItems[0]?.displayName).toBe("Persönlich");
    expect(
      model.rows[0]?.kind === "section-header" ? model.rows[0].displayName : null,
    ).toBe("Persönlich");
  });

  it("does not prematurely snap to bottom section when list overflows by <= 4px", () => {
    const catalog: SoundboardPickerCatalog = {
      room_id: ACTIVE_ROOM_ID,
      sections: [
        makeSection({
          id: "room:!voice:example.org",
          kind: "room",
          display_name: "Voice",
          sounds: [makeSound({}, { shortcode: "a", body: "A" })],
          rooms: [],
        }),
        makeSection({
          id: "built_in",
          kind: "built_in",
          display_name: "Tungstn",
          sounds: [
            makeSound(
              { room_id: "!builtin:tungstn.invalid", scope: "built_in", is_external: true },
              { shortcode: "q", body: "Quack" },
            ),
          ],
          rooms: [],
        }),
      ],
    };

    const model = buildSoundboardPickerModel({
      catalog,
      activeRoomId: ACTIVE_ROOM_ID,
      favorites: [],
      collapsedSectionIds: new Set(),
      searchQuery: "",
      favoritesLabel: "Favorites",
    });

    // Overflow is only 3px (scrollSize 339 vs viewportSize 336): 1px scroll must stay on top section.
    expect(
      resolveScrollActiveSectionId({
        offset: 1,
        scrollSize: 339,
        viewportSize: 336,
        findItemIndex: () => 0,
        rows: model.rows,
        railItems: model.railItems,
      }),
    ).toBe("room:!voice:example.org");

    // Reaching the actual bottom (offset === 3) snaps to the bottom section.
    expect(
      resolveScrollActiveSectionId({
        offset: 3,
        scrollSize: 339,
        viewportSize: 336,
        findItemIndex: () => 0,
        rows: model.rows,
        railItems: model.railItems,
      }),
    ).toBe("built_in");
  });
});
