import { describe, expect, it } from "vitest";
import {
  createFuzzySearchIndex,
  filterByFuzzyQuery,
  highlightFuzzyText,
  type FuzzyMatchStrategy,
} from "./fuzzy-filter";

describe("fuzzy filter", () => {
  it("uses fzf subsequences with accent and separator normalization", () => {
    expect(matches("Résumé Planning", "resume-plan")).toBe(true);
    expect(matches("Alice Example", "alce")).toBe(true);
    expect(matches("Matrix Rust SDK", "mus")).toBe(true);
    expect(matches("General", "gxneral")).toBe(false);
    expect(matches("General", "zzzz")).toBe(false);
  });

  it("requires every query term while allowing fields to be searched together", () => {
    const searchText = ["Alice Example", "@alice:example.org"];

    expect(matches(searchText, "alice example.org")).toBe(true);
    expect(matches(searchText, "alice missing")).toBe(false);
  });

  it("ranks stronger fzf matches while preserving object identity", () => {
    const rooms = [
      { id: "matrix", name: "Matrix Rust SDK" },
      { id: "musing", name: "Musing" },
      { id: "music", name: "Music" },
    ];

    const result = filterByFuzzyQuery(rooms, "mus", (room) => room.name);

    expect(result).toEqual([rooms[2], rooms[1], rooms[0]]);
    expect(result[0]).toBe(rooms[2]);
    expect(rooms.map((room) => room.id)).toEqual(["matrix", "musing", "music"]);
  });

  it("returns every item for a blank query", () => {
    const items = ["one", "two"];
    expect(filterByFuzzyQuery(items, "  ", (item) => item)).toEqual(items);
  });

  it("uses fzf's native smart-case behavior", () => {
    const items = ["Alice Example", "alice Example", "ALICE Example"];

    expect(filterByFuzzyQuery(items, "alice", (item) => item)).toEqual(items);
    expect(filterByFuzzyQuery(items, "ALICE", (item) => item)).toEqual(["ALICE Example"]);
    expect(filterByFuzzyQuery(items, "Alice", (item) => item)).toEqual(["Alice Example"]);
    expect(matches("Alice Example", "Alce")).toBe(true);
    expect(matches("alice Example", "Alce")).toBe(false);
  });

  it("highlights contiguous exact matches and scattered subsequence matches", () => {
    expect(highlightFuzzyText("Alice Example", "alice")).toEqual([
      { matched: true, text: "Alice" },
      { matched: false, text: " Example" },
    ]);
    expect(highlightFuzzyText("Community Lounge", "lunge")).toEqual([
      { matched: false, text: "Community " },
      { matched: true, text: "L" },
      { matched: false, text: "o" },
      { matched: true, text: "unge" },
    ]);
    expect(highlightFuzzyText("Alice Example", "alce")).toEqual([
      { matched: true, text: "Al" },
      { matched: false, text: "i" },
      { matched: true, text: "ce" },
      { matched: false, text: " Example" },
    ]);
    expect(highlightFuzzyText("🎵 • Music", "mus")).toEqual([
      { matched: false, text: "🎵 • " },
      { matched: true, text: "Mus" },
      { matched: false, text: "ic" },
    ]);
  });

  it("does not add typo substitutions or transpositions outside fzf", () => {
    expect(highlightFuzzyText("General", "gxneral")).toEqual([
      { matched: false, text: "General" },
    ]);
    expect(highlightFuzzyText("General", "geenral")).toEqual([
      { matched: false, text: "General" },
    ]);
  });

  it("maps normalized accent matches back to the original display text", () => {
    expect(highlightFuzzyText("Résumé Planning", "resume plan")).toEqual([
      { matched: true, text: "Résumé" },
      { matched: false, text: " " },
      { matched: true, text: "Plan" },
      { matched: false, text: "ning" },
    ]);
    expect(highlightFuzzyText("Re\u0301sume\u0301", "resume")).toEqual([
      { matched: true, text: "Re\u0301sume\u0301" },
    ]);
  });

  it("uses fzf smart-case behavior when highlighting", () => {
    expect(highlightFuzzyText("Alice Example", "ALICE")).toEqual([
      { matched: false, text: "Alice Example" },
    ]);
    expect(highlightFuzzyText("ALICE Example", "alice")).toEqual([
      { matched: true, text: "ALICE" },
      { matched: false, text: " Example" },
    ]);
  });

  it("accepts an injected matching strategy for deterministic consumers and tests", () => {
    const preparedQueries: string[] = [];
    const strategy: FuzzyMatchStrategy = {
      prepare<T>(items: readonly T[]) {
        return {
          find(query) {
            preparedQueries.push(query);
            return query === "pick"
              ? [{
                  end: 1,
                  item: items[1]!,
                  positions: new Set([0]),
                  score: 99,
                  start: 0,
                }]
              : [];
          },
        };
      },
    };
    const index = createFuzzySearchIndex(["first", "second"], (item) => item, strategy);

    expect(index.search("pick").map((result) => result.item)).toEqual(["second"]);
    expect(preparedQueries).toEqual(["pick"]);
  });

  function matches(searchText: string | readonly string[], query: string): boolean {
    return filterByFuzzyQuery([searchText], query, (item) => item).length > 0;
  }
});
