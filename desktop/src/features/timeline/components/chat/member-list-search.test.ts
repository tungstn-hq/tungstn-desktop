import { describe, expect, it } from "vitest";
import { MemberPresence, MemberRole, type MemberInfo } from "@/core/types";
import {
  createMemberSearchIndex,
  highlightMemberDisplayName,
  highlightMemberUserId,
} from "./member-list-search";

function member(overrides: Partial<MemberInfo>): MemberInfo {
  return {
    user_id: "@alice:example.org",
    display_name: "Alice",
    avatar_url: null,
    role: MemberRole.Member,
    presence: MemberPresence.Online,
    power_level: 0,
    is_creator: false,
    ...overrides,
  };
}

function matchedTexts(parts: readonly { matched: boolean; text: string }[]): string[] {
  return parts.filter((part) => part.matched).map((part) => part.text);
}

describe("member-list-search", () => {
  const members: MemberInfo[] = [
    member({ user_id: "@duck.:matrix.org", display_name: "duck ☀️" }),
    member({ user_id: "@daniel:conduit.sonck.nl", display_name: "Daniël Sonck 🦴" }),
    member({ user_id: "@jade:starstruck.systems", display_name: "Jade" }),
    member({ user_id: "@bob:matrix.org", display_name: "Bob" }),
    member({ user_id: "@matrix:example.org", display_name: "Alice" }),
    member({ user_id: "@bot:example.org", display_name: "Matrix Bot" }),
    member({ user_id: "@carol:sub.matrix.org", display_name: "Carol" }),
    member({ user_id: "@dave:conduit.sonck.nl", display_name: "Duck" }),
    member({ user_id: "@charlie:example.org", display_name: null }),
  ];

  it("does not bridge across ':' or fuzzy-match scattered homeserver letters", () => {
    const index = createMemberSearchIndex(members);
    const result = index.search("duck");

    expect(result.isFiltering).toBe(true);
    expect(result.members.map((entry) => entry.user_id)).toEqual([
      "@dave:conduit.sonck.nl",
      "@duck.:matrix.org",
    ]);
    // Neither @daniel:conduit.sonck.nl nor @jade:starstruck.systems should match "duck".
    expect(result.members.some((entry) => entry.user_id === "@daniel:conduit.sonck.nl")).toBe(false);
    expect(result.members.some((entry) => entry.user_id === "@jade:starstruck.systems")).toBe(false);

    // Highlighting @dave:conduit.sonck.nl for "duck" must not highlight scattered homeserver letters.
    expect(matchedTexts(highlightMemberDisplayName("Duck", "duck"))).toEqual(["Duck"]);
    expect(matchedTexts(highlightMemberUserId("@dave:conduit.sonck.nl", "duck"))).toEqual([]);
    expect(matchedTexts(highlightMemberUserId("@duck.:matrix.org", "duck"))).toEqual(["duck"]);
  });

  it("matches homeservers by contiguous substring and ranks name > localpart > homeserver", () => {
    const index = createMemberSearchIndex(members);

    // Contiguous homeserver substring works (including dots).
    expect(index.search("sonck.nl").members.map((entry) => entry.user_id)).toEqual([
      "@daniel:conduit.sonck.nl",
      "@dave:conduit.sonck.nl",
    ]);
    expect(matchedTexts(highlightMemberDisplayName("Daniël Sonck 🦴", "sonck.nl"))).toEqual([]);
    expect(matchedTexts(highlightMemberUserId("@daniel:conduit.sonck.nl", "sonck.nl"))).toEqual(["sonck.nl"]);

    // Scattered fuzzy query matches display name/localpart, but does not fuzzy-match homeservers.
    expect(index.search("mtrx").members.map((entry) => entry.user_id)).toEqual([
      "@bot:example.org",
      "@matrix:example.org",
    ]);
    expect(index.search("bob mtrx").members).toEqual([]);
    expect(index.search(":mtrx").members).toEqual([]);

    // Multi-term combining display name and contiguous homeserver works.
    expect(index.search("bob matrix").members.map((entry) => entry.user_id)).toEqual([
      "@bob:matrix.org",
    ]);
    expect(matchedTexts(highlightMemberDisplayName("Bob", "bob matrix"))).toEqual(["Bob"]);
    expect(matchedTexts(highlightMemberUserId("@bob:matrix.org", "bob matrix"))).toEqual(["bob", "matrix"]);

    // Ranking: display name ("Matrix Bot") > localpart ("@matrix") > homeserver start ("matrix.org") > subdomain ("sub.matrix.org").
    expect(index.search("matrix").members.map((entry) => entry.user_id)).toEqual([
      "@bot:example.org",
      "@matrix:example.org",
      "@bob:matrix.org",
      "@duck.:matrix.org",
      "@carol:sub.matrix.org",
    ]);

    // Smart-case applies to homeserver substrings too.
    expect(index.search("Matrix").members.map((entry) => entry.user_id)).toEqual([
      "@bot:example.org",
    ]);
  });

  it("supports explicit ':' queries targeting localpart and/or homeserver", () => {
    const index = createMemberSearchIndex(members);

    expect(index.search("@jade:star").members.map((entry) => entry.user_id)).toEqual([
      "@jade:starstruck.systems",
    ]);
    expect(matchedTexts(highlightMemberDisplayName("Jade", "@jade:star"))).toEqual([]);
    expect(matchedTexts(highlightMemberUserId("@jade:starstruck.systems", "@jade:star"))).toEqual([
      "@jade",
      "star",
    ]);

    expect(index.search(":conduit").members.map((entry) => entry.user_id)).toEqual([
      "@daniel:conduit.sonck.nl",
      "@dave:conduit.sonck.nl",
    ]);
    expect(matchedTexts(highlightMemberUserId("@daniel:conduit.sonck.nl", ":conduit"))).toEqual([
      "conduit",
    ]);

    expect(index.search("@duck.:matrix.org").members.map((entry) => entry.user_id)).toEqual([
      "@duck.:matrix.org",
    ]);
    expect(matchedTexts(highlightMemberUserId("@duck.:matrix.org", "@duck.:matrix.org"))).toEqual([
      "@duck",
      "matrix.org",
    ]);

    expect(index.search("duck:").members.map((entry) => entry.user_id)).toEqual([
      "@duck.:matrix.org",
    ]);

    expect(index.search("@jade:other").members).toEqual([]);
  });

  it("treats blank, separator-only, and bare colon queries as unfiltered even for empty lists", () => {
    const emptyIndex = createMemberSearchIndex([]);
    for (const query of ["", "   ", "---", "...", ":"]) {
      expect(emptyIndex.search(query)).toEqual({ isFiltering: false, members: [] });
    }

    const index = createMemberSearchIndex(members);
    for (const query of ["", "   ", "---", ":"]) {
      const outcome = index.search(query);
      expect(outcome.isFiltering).toBe(false);
      expect(outcome.members).toHaveLength(members.length);
    }
  });

  it("handles repeated homeserver substrings and case-folding Unicode offsets accurately", () => {
    const edgeMembers = [
      member({ user_id: "@mid:ymatrix.other.org", display_name: "Mid" }),
      member({ user_id: "@dup:xmatrix.matrix.org", display_name: "Dup" }),
    ];
    const index = createMemberSearchIndex(edgeMembers);
    expect(index.search("matrix").members.map((entry) => entry.user_id)).toEqual([
      "@dup:xmatrix.matrix.org",
      "@mid:ymatrix.other.org",
    ]);
    expect(highlightMemberUserId("@dup:xmatrix.matrix.org", "matrix")).toEqual([
      { matched: false, text: "@dup:xmatrix." },
      { matched: true, text: "matrix" },
      { matched: false, text: ".org" },
    ]);

    expect(highlightMemberUserId("@idn:\u0130.example.org", ":example.org")).toEqual([
      { matched: false, text: "@idn:\u0130." },
      { matched: true, text: "example.org" },
    ]);
    expect(highlightMemberUserId("@idn2:\u0130a", ":a")).toEqual([
      { matched: false, text: "@idn2:\u0130" },
      { matched: true, text: "a" },
    ]);
  });
});
