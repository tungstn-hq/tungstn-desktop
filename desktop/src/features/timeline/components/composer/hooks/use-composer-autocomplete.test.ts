// @vitest-environment happy-dom

import { beforeEach, describe, expect, it } from "vitest";
import { EmoticonUsage } from "@/core/types";
import type { Emoticon, EmoticonPack, Permissions } from "@/core/types";
import type { EffectiveEmoticonEntry } from "../../emoticons/room-emoticon-utils";
import type { ScoredAutocompleteOption } from "../composer-autocomplete-model";
import type { NativeEmojiAutocompleteSource } from "./native-emoji-autocomplete";
import { buildAutocompleteOptions } from "./use-composer-autocomplete";

function emojiState(query: string) {
  return {
    kind: "emoji" as const,
    query,
    start: 0,
    end: query.length + 1,
  };
}

function commandState(query: string) {
  return {
    kind: "command" as const,
    query,
    start: 0,
    end: query.length + 1,
  };
}

function makeEntries(name: string, shortcodes: string[]): EffectiveEmoticonEntry[] {
  const emoticons = shortcodes.map((shortcode): Emoticon => ({
    shortcode,
    url: `https://emoji.test/${shortcode}.webp`,
    local_url: null,
    repair_url: null,
    bad_candidate_urls: [],
    display_name: shortcode === "party" ? "Tungstn Party" : null,
    body: shortcode === "party" ? "confetti dance" : null,
    usage: EmoticonUsage.Inherit,
    image: {
      key: shortcode,
      url: `https://emoji.test/${shortcode}.webp`,
      display_name: shortcode === "party" ? "Tungstn Party" : null,
      body: shortcode === "party" ? "confetti dance" : null,
    },
    emoji_id: null,
    pack_ref: null,
    sha256: null,
    mime: null,
    width: null,
    height: null,
    repair_mirrors: [],
    has_local_verified_copy: false,
    last_fetch_failed_at: null,
    last_validated_at: null,
    last_validated_url: null,
    last_request_opened_at: null,
    last_request_claimed_at: null,
    last_repair_published_at: null,
    bad_publishers: [],
    missing_sidecar: false,
  }));
  const pack: EmoticonPack = {
    id: name,
    state_key: name,
    name,
    avatar_url: null,
    usage: EmoticonUsage.Emoji,
    emoticons,
    image_pack: {
      id: name,
      state_key: name,
      display_name: name,
      avatar_url: null,
      usage: EmoticonUsage.Emoji,
      images: emoticons.map((emoticon) => emoticon.image),
    },
  };

  return emoticons.map((emoticon) => ({
    pack,
    emoticon,
    usage: EmoticonUsage.Emoji,
    source: "room",
  }));
}

function nativeEmojiOption(
  label: string,
  native: string,
  meta: string,
  score = 0,
  order = 0,
): ScoredAutocompleteOption {
  return {
    option: {
      kind: "emoji",
      label,
      slug: native,
      meta,
      icon: null,
      native,
    },
    score,
    source: "native",
    order,
  };
}

const frequentNativeEmojiOptions = [
  nativeEmojiOption("+1", "👍", "Thumbs Up", 0, 0),
  nativeEmojiOption("grinning", "😀", "Grinning Face", 0, 1),
  nativeEmojiOption("kissing_heart", "😘", "Face Blowing a Kiss", 0, 2),
  nativeEmojiOption("heart_eyes", "😍", "Smiling Face with Heart-Eyes", 0, 3),
  nativeEmojiOption("laughing", "😆", "Grinning Squinting Face", 0, 4),
  nativeEmojiOption("stuck_out_tongue_winking_eye", "😜", "Winking Face with Tongue", 0, 5),
  nativeEmojiOption("sweat_smile", "😅", "Grinning Face with Sweat", 0, 6),
  nativeEmojiOption("joy", "😂", "Face with Tears of Joy", 0, 7),
  nativeEmojiOption("scream", "😱", "Face Screaming in Fear", 0, 8),
  nativeEmojiOption("disappointed", "😞", "Disappointed Face", 0, 9),
  nativeEmojiOption("unamused", "😒", "Unamused Face", 0, 10),
  nativeEmojiOption("weary", "😩", "Weary Face", 0, 11),
];

const nativeOptionsByQuery = new Map<string, ScoredAutocompleteOption[]>([
  ["grinn", [nativeEmojiOption("grinning", "😀", "Grinning Face")]],
  ["thumbsup", [nativeEmojiOption("thumbsup", "👍", "Thumbs Up")]],
  ["awesome", [nativeEmojiOption("+1", "👍", "Thumbs Up")]],
  ["red heart", [nativeEmojiOption("heart", "❤️", "Red Heart")]],
  [")", [nativeEmojiOption("slightly_smiling_face", "🙂", "Slightly Smiling Face")]],
  ["(", [nativeEmojiOption("disappointed", "😞", "Disappointed Face")]],
  ["star_struck", [nativeEmojiOption("star-struck", "🤩", "Star-Struck")]],
  ["grinning", [nativeEmojiOption("grinning", "😀", "Grinning Face")]],
]);

function makeNativeEmojiSource(
  overrides: Partial<NativeEmojiAutocompleteSource> = {},
): NativeEmojiAutocompleteSource {
  const optionsByNative = new Map(
    frequentNativeEmojiOptions.map((option) => [option.option.native ?? option.option.slug, option.option]),
  );

  const defaultOptions = (state: { query: string }) => nativeOptionsByQuery.get(state.query) ?? [];

  return {
    defaultOptions,
    optionByNative: (native) => optionsByNative.get(native) ?? null,
    search: async (state) => defaultOptions(state),
    ...overrides,
  };
}

const fakeNativeEmojiSource = makeNativeEmojiSource();

function makePermissions(overrides: Partial<Permissions> = {}): Permissions {
  return {
    can_ban: true,
    can_change_roles: false,
    can_change_visibility: false,
    can_edit_avatar: false,
    can_edit_children: false,
    can_edit_emoticons: false,
    can_edit_name: false,
    can_edit_topic: false,
    can_enable_e2ee: false,
    can_invite: false,
    can_kick: true,
    can_redact_others: false,
    can_send_message: true,
    can_upgrade_room: false,
    ...overrides,
  };
}

function buildOptions(
  state: Parameters<typeof buildAutocompleteOptions>[0],
  customEmojiEntries: EffectiveEmoticonEntry[] = [],
  nativeEmojiOptions?: ScoredAutocompleteOption[],
  permissions?: Permissions | null,
) {
  return buildAutocompleteOptions(
    state,
    customEmojiEntries,
    [],
    fakeNativeEmojiSource,
    nativeEmojiOptions,
    undefined,
    permissions,
  );
}

describe("buildAutocompleteOptions", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("suggests native emoji from the injected source by canonical shorthand", () => {
    const options = buildOptions(emojiState("grinn"));

    expect(options[0]).toMatchObject({
      kind: "emoji",
      label: "grinning",
      slug: "😀",
      native: "😀",
      meta: "Grinning Face",
    });
  });

  it("suggests native emoji by source aliases", () => {
    const options = buildOptions(emojiState("thumbsup"));

    expect(options[0]).toMatchObject({
      kind: "emoji",
      label: "thumbsup",
      slug: "👍",
      native: "👍",
      meta: "Thumbs Up",
    });
  });

  it("includes source-supplied native keyword results", () => {
    const options = buildOptions(emojiState("awesome"));

    expect(options).toContainEqual(expect.objectContaining({
      kind: "emoji",
      label: "+1",
      slug: "👍",
      native: "👍",
      meta: "Thumbs Up",
    }));
  });

  it("includes source-supplied native display name results", () => {
    const options = buildOptions(emojiState("red heart"));

    expect(options[0]).toMatchObject({
      kind: "emoji",
      label: "heart",
      slug: "❤️",
      native: "❤️",
      meta: "Red Heart",
    });
  });

  it("matches native emoticons with the trigger colon included", async () => {
    const smileState = emojiState(")");
    const frownState = emojiState("(");
    const smileOptions = buildOptions(smileState, [], await fakeNativeEmojiSource.search(smileState));
    const frownOptions = buildOptions(frownState, [], await fakeNativeEmojiSource.search(frownState));

    expect(smileOptions[0]).toMatchObject({
      kind: "emoji",
      slug: "🙂",
      native: "🙂",
      meta: "Slightly Smiling Face",
    });
    expect(frownOptions[0]).toMatchObject({
      kind: "emoji",
      slug: "😞",
      native: "😞",
      meta: "Disappointed Face",
    });
  });

  it("matches native shorthands across hyphens and underscores", () => {
    const options = buildOptions(emojiState("star_struck"));

    expect(options[0]).toMatchObject({
      kind: "emoji",
      label: "star-struck",
      slug: "🤩",
      native: "🤩",
      meta: "Star-Struck",
    });
  });

  it("keeps custom emoji ahead of native emoji when shorthands collide", () => {
    const options = buildOptions(emojiState("grinning"), makeEntries("Room", ["grinning"]));

    expect(options[0]).toMatchObject({
      kind: "emoji",
      label: "grinning",
      slug: ":grinning:",
      meta: "Room",
      icon: "https://emoji.test/grinning.webp",
    });
    expect(options[1]).toMatchObject({
      kind: "emoji",
      label: "grinning",
      slug: "😀",
      native: "😀",
    });
  });

  it("uses Emoji Mart frequent emoji for an empty emoji query", () => {
    const options = buildOptions(emojiState(""), makeEntries("Room", ["party", "blobcat"]));

    expect(options).toHaveLength(12);
    expect(options.slice(0, 3)).toEqual([
      expect.objectContaining({ label: "+1", slug: "👍" }),
      expect.objectContaining({ label: "grinning", slug: "😀" }),
      expect.objectContaining({ label: "kissing_heart", slug: "😘" }),
    ]);
    expect(options.some((option) => option.native)).toBe(true);
  });

  it("includes available room emoji from Emoji Mart's frequent list for an empty emoji query", () => {
    window.localStorage.setItem("emoji-mart.frequently", JSON.stringify({
      "room-blobcat": 9,
      joy: 4,
    }));

    const options = buildOptions(emojiState(""), makeEntries("Room", ["party", "blobcat"]));

    expect(options.slice(0, 3)).toEqual([
      expect.objectContaining({ label: "blobcat", slug: ":blobcat:" }),
      expect.objectContaining({ label: "joy", slug: "😂" }),
      expect.objectContaining({ label: "+1", slug: "👍" }),
    ]);
  });

  it("omits frequent room emoji that are not available in the current room", () => {
    window.localStorage.setItem("emoji-mart.frequently", JSON.stringify({
      "room-glizzy": 9,
      "room-blobcat": 8,
      joy: 4,
    }));

    const options = buildOptions(emojiState(""), makeEntries("Room", ["blobcat"]));

    expect(options).toContainEqual(expect.objectContaining({ label: "blobcat", slug: ":blobcat:" }));
    expect(options).toContainEqual(expect.objectContaining({ label: "joy", slug: "😂" }));
    expect(options).not.toContainEqual(expect.objectContaining({ label: "glizzy" }));
  });

  it("searches picker custom emoji entries by shortcode, display name, and body", () => {
    expect(buildOptions(emojiState("party"), makeEntries("Room", ["party"]))[0]).toMatchObject({
      kind: "emoji",
      label: "party",
      slug: ":party:",
      icon: "https://emoji.test/party.webp",
    });
    expect(buildOptions(emojiState("tungstn"), makeEntries("Room", ["party"]))).toContainEqual(
      expect.objectContaining({ label: "party" }),
    );
    expect(buildOptions(emojiState("confetti"), makeEntries("Room", ["party"]))).toContainEqual(
      expect.objectContaining({ label: "party" }),
    );
  });

  it("suggests the GIF slash command", () => {
    expect(buildOptions(commandState("g"))[0]).toMatchObject({
      kind: "command",
      label: "gif",
      slug: "/gif",
      meta: "/gif [search]",
    });
  });

  it("suggests active slash commands and omits stale stub commands", () => {
    const labels = buildOptions(commandState("")).map((option) => option.label);

    expect(labels).toEqual(["ban", "gif", "ignore", "join", "kick", "leave", "me", "unignore"]);
    expect(buildOptions(commandState("lea"))[0]).toMatchObject({
      kind: "command", label: "leave", slug: "/leave", meta: "/leave",
    });
    expect(buildOptions(commandState("join"))[0]).toMatchObject({
      kind: "command",
      label: "join",
      slug: "/join",
      description: "Join a room or space",
      meta: "/join #room:server",
    });
  });

  it("suggests /me by its name and emote/action search labels", () => {
    for (const query of ["me", "emote", "action"]) {
      expect(buildOptions(commandState(query))[0]).toMatchObject({
        kind: "command",
        label: "me",
        slug: "/me",
        meta: "/me action",
      });
    }
  });

  it("filters /kick and /ban based on room moderation permissions", () => {
    const noKick = buildOptions(commandState(""), [], undefined, makePermissions({ can_kick: false, can_ban: true }))
      .map((option) => option.label);
    expect(noKick).not.toContain("kick");
    expect(noKick).toContain("ban");
    expect(buildOptions(commandState("kick"), [], undefined, makePermissions({ can_kick: false }))).toEqual([]);

    const noBan = buildOptions(commandState(""), [], undefined, makePermissions({ can_kick: true, can_ban: false }))
      .map((option) => option.label);
    expect(noBan).toContain("kick");
    expect(noBan).not.toContain("ban");
    expect(buildOptions(commandState("ban"), [], undefined, makePermissions({ can_ban: false }))).toEqual([]);

    const allAllowed = buildOptions(commandState(""), [], undefined, makePermissions({ can_kick: true, can_ban: true }))
      .map((option) => option.label);
    expect(allAllowed).toEqual(["ban", "gif", "ignore", "join", "kick", "leave", "me", "unignore"]);

    const unknownPermissions = buildOptions(commandState(""), [], undefined, null).map((option) => option.label);
    expect(unknownPermissions).toEqual(["ban", "gif", "ignore", "join", "kick", "leave", "me", "unignore"]);
  });

  it("suggests ignored-user slash commands by command name", () => {
    expect(buildOptions(commandState("un"))[0]).toMatchObject({
      kind: "command",
      label: "unignore",
      slug: "/unignore",
      meta: "/unignore Matrix MXID",
    });
  });
});
