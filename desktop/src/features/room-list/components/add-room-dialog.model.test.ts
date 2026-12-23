import { describe, expect, it } from "vitest";
import type { RoomAccessPreview, RoomSummary, SpaceSummary } from "@/core/types";
import { RoomType } from "@/core/types";
import {
  canEnableE2eeForCreate,
  canSubmitCreateRequest,
  filterExistingEntries,
  getExistingEntries,
  getJoinAccessMode,
  getVisibleVisibilityOptions,
  isLikelyCompleteMatrixRoomAddress,
  normalizeCreateEnableE2ee,
  normalizeCreateRoomAliasName,
  parseMatrixAddress,
  resolveCreateRoomAliasName,
  slugifyRoomAlias,
  slugifyRoomAliasPlaceholder,
  validateCreateForm,
} from "./add-room-dialog.model";

function preview(overrides: Partial<RoomAccessPreview>): RoomAccessPreview {
  return {
    client_id: "client",
    room_id: "!room:example.com",
    address: "#room:example.com",
    display_name: "Room",
    avatar_url: null,
    topic: null,
    room_type: RoomType.Default,
    is_direct: false,
    member_count: 4,
    membership: "Unknown",
    join_rule: "Public",
    join_rule_raw: "public",
    allowed_room_ids: [],
    can_join_restricted: false,
    ...overrides,
  };
}

const sampleSpace = {
  space_id: "!space:matrix.org",
  client_id: "client-1",
  display_name: "Product",
  avatar_url: null,
  banner_url: null,
  topic: "Product discussions",
  membership: "Joined",
  order: null,
  permalink: null,
  room_version: null,
  upgrade: null,
} as unknown as SpaceSummary;

const sampleRoom = {
  room_id: "!design:matrix.org",
  client_id: "client-1",
  display_name: "Design Systems",
  avatar_url: "mxc://matrix.org/avatar",
  topic: "Tokens and dialog primitives",
  membership: "Joined",
  room_type: RoomType.Default,
} as unknown as RoomSummary;

describe("getJoinAccessMode", () => {
  it("starts in preview mode before access details are loaded", () => {
    expect(getJoinAccessMode(null)).toBe("preview");
  });

  it("requests access for knockable rooms", () => {
    expect(getJoinAccessMode(preview({ join_rule: "Knock" }))).toBe("knock");
  });

  it("joins knock-restricted rooms when the user satisfies the restriction", () => {
    expect(
      getJoinAccessMode(preview({ join_rule: "KnockRestricted", can_join_restricted: true })),
    ).toBe("join");
  });

  it("shows pending for an existing knock", () => {
    expect(getJoinAccessMode(preview({ membership: "Knocked", join_rule: "Knock" }))).toBe("pending");
  });

  it("blocks invite-only rooms", () => {
    expect(getJoinAccessMode(preview({ join_rule: "Invite" }))).toBe("blocked");
  });
});

describe("create encryption normalization", () => {
  it("allows encryption for private and restricted rooms", () => {
    expect(canEnableE2eeForCreate(RoomType.Default, "Private")).toBe(true);
    expect(canEnableE2eeForCreate(RoomType.Default, "Restricted")).toBe(true);
    expect(canEnableE2eeForCreate(RoomType.Default, "Public")).toBe(false);
    expect(canEnableE2eeForCreate(RoomType.Space, "Private")).toBe(false);
  });

  it("does not submit encryption for public rooms or spaces", () => {
    expect(normalizeCreateEnableE2ee(RoomType.Default, "Public", true)).toBe(false);
    expect(normalizeCreateEnableE2ee(RoomType.Space, "Private", true)).toBe(false);
  });

  it("preserves an explicit encryption opt-out", () => {
    expect(normalizeCreateEnableE2ee(RoomType.Default, "Private", false)).toBe(false);
  });
});

describe("create room alias normalization", () => {
  it("requires an address for public rooms", () => {
    expect(canSubmitCreateRequest("General", "Public", "")).toBe(false);
    expect(canSubmitCreateRequest("General", "Public", "general")).toBe(true);
  });

  it("does not require an address for private rooms", () => {
    expect(canSubmitCreateRequest("General", "Private", "")).toBe(true);
  });

  it("submits aliases only for public rooms", () => {
    expect(normalizeCreateRoomAliasName("Public", " general ")).toBe("general");
    expect(normalizeCreateRoomAliasName("Private", " general ")).toBeNull();
  });

  it("validates create form fields for private and public visibility", () => {
    expect(validateCreateForm("", "Private", "")).toEqual({ name: "emptyName" });
    expect(validateCreateForm("   ", "Public", "")).toEqual({
      name: "emptyName",
      alias: "emptyAddress",
    });
    expect(validateCreateForm("General", "Public", "")).toEqual({
      alias: "emptyAddress",
    });
    expect(validateCreateForm("General", "Public", "   ")).toEqual({
      alias: "emptyAddress",
    });
    expect(validateCreateForm("🎉🚀", "Public", slugifyRoomAlias("🎉🚀"))).toEqual({
      alias: "emptyAddress",
    });
    expect(validateCreateForm("General", "Public", "general")).toEqual({});
    expect(validateCreateForm("General", "Private", "")).toEqual({});
    expect(validateCreateForm("General", "Restricted", "")).toEqual({});
  });

  it("resolves linked auto-fill alias until manually edited", () => {
    expect(resolveCreateRoomAliasName("Design Reviews", "", false)).toBe("design-reviews");
    expect(resolveCreateRoomAliasName("🎉🚀", "", false)).toBe("");
    expect(resolveCreateRoomAliasName("Design Reviews", "custom-alias", true)).toBe("custom-alias");
    expect(resolveCreateRoomAliasName("Design Reviews", "", true)).toBe("");
  });

  it("filters visibility options by room type and space context", () => {
    expect(getVisibleVisibilityOptions(RoomType.Default, null).map((o) => o.value)).toEqual([
      "Private",
      "Public",
    ]);
    expect(getVisibleVisibilityOptions(RoomType.Default, sampleSpace).map((o) => o.value)).toEqual([
      "Restricted",
      "Private",
      "Public",
    ]);
    expect(getVisibleVisibilityOptions(RoomType.Space, sampleSpace).map((o) => o.value)).toEqual([
      "Private",
      "Public",
    ]);
  });
});

describe("address and existing room helpers", () => {
  it("detects likely complete Matrix room addresses for live preview", () => {
    expect(isLikelyCompleteMatrixRoomAddress("#general:matrix.org")).toBe(true);
    expect(isLikelyCompleteMatrixRoomAddress("!abc123:example.co.uk")).toBe(true);
    expect(isLikelyCompleteMatrixRoomAddress("  #dev:chat.example.com  ")).toBe(true);
    expect(isLikelyCompleteMatrixRoomAddress("#general:m")).toBe(false);
    expect(isLikelyCompleteMatrixRoomAddress("#general:")).toBe(false);
    expect(isLikelyCompleteMatrixRoomAddress("general:matrix.org")).toBe(false);
    expect(isLikelyCompleteMatrixRoomAddress("@alice:matrix.org")).toBe(false);
    expect(isLikelyCompleteMatrixRoomAddress("#has space:matrix.org")).toBe(false);
  });

  it("slugifies room names into safe public aliases and yields empty for non-ASCII/emoji-only names", () => {
    expect(slugifyRoomAlias("Design Systems")).toBe("design-systems");
    expect(slugifyRoomAlias("  Q4 / Launch!  ")).toBe("q4-launch");
    expect(slugifyRoomAlias("   ")).toBe("");
    expect(slugifyRoomAlias("🎉🚀")).toBe("");
    expect(slugifyRoomAlias("日本語ルーム")).toBe("");
    expect(slugifyRoomAliasPlaceholder("Design Systems")).toBe("design-systems");
  });

  it("parses sigil, localpart, colon, and server from addresses", () => {
    expect(parseMatrixAddress("#tungstn:matrix.org")).toEqual({
      sigil: "#",
      localPart: "tungstn",
      colon: ":",
      server: "matrix.org",
    });
    expect(parseMatrixAddress("local-only")).toEqual({
      sigil: "",
      localPart: "local-only",
      colon: "",
      server: "",
    });
  });

  it("builds and filters existing entries across title, topic, and room id", () => {
    const entries = getExistingEntries(
      sampleSpace,
      [sampleRoom],
      [
        sampleSpace,
        {
          ...sampleSpace,
          space_id: "!ops:matrix.org",
          display_name: "Operations",
          topic: "Deployments",
        } as unknown as SpaceSummary,
      ],
      [],
    );

    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      id: "!design:matrix.org",
      title: "Design Systems",
      topic: "Tokens and dialog primitives",
      avatarUrl: "mxc://matrix.org/avatar",
      kind: "Room",
    });

    expect(filterExistingEntries(entries, "primitives")).toHaveLength(1);
    expect(filterExistingEntries(entries, "!ops:matrix.org")).toHaveLength(1);
    expect(filterExistingEntries(entries, "   ")).toHaveLength(2);
    expect(filterExistingEntries(entries, "missing")).toHaveLength(0);
  });
});
