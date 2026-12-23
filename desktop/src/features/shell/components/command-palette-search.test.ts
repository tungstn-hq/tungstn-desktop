import { describe, expect, it } from "vitest";
import type { FuzzyMatchStrategy } from "@/shared/fuzzy-filter";
import {
  createCommandPaletteSearchIndex,
  highlightSearchText,
  type CommandPaletteSearchItem,
} from "./command-palette-search";

interface SearchItem extends CommandPaletteSearchItem {
  id: string;
}

describe("command palette search", () => {
  const items: SearchItem[] = [
    {
      aliases: ["microphone", "audio", "mic"],
      category: "Voice",
      id: "mute",
      title: "Toggle mute",
    },
  ];

  it("prioritizes titles, then aliases, then categories", () => {
    const index = createCommandPaletteSearchIndex(items);
    const titleScore = index.search("toggle mute")[0]?.score ?? 0;
    const aliasScore = index.search("microphone")[0]?.score ?? 0;
    const categoryScore = index.search("voice")[0]?.score ?? 0;

    expect(titleScore).toBeGreaterThan(aliasScore);
    expect(aliasScore).toBeGreaterThan(categoryScore);
  });

  it("matches terms across independently weighted fields", () => {
    const index = createCommandPaletteSearchIndex(items);

    expect(index.search("voice mic")).toHaveLength(1);
    expect(index.search("room mic")).toHaveLength(0);
  });

  it("uses fzf subsequence matching", () => {
    const index = createCommandPaletteSearchIndex<SearchItem>([
      {
        aliases: ["preferences"],
        category: "Settings",
        id: "settings",
        title: "Open settings",
      },
    ]);

    expect(index.search("setings")).toHaveLength(1);
    expect(index.search("preferences")).toHaveLength(1);
  });

  it("normalizes accents and separators", () => {
    const index = createCommandPaletteSearchIndex<SearchItem>([
      {
        aliases: [],
        category: "App settings",
        id: "language",
        title: "Résumé language",
      },
    ]);

    expect(index.search("resume-language")).toHaveLength(1);
  });

  it("returns subtle highlight segments for exact and fuzzy title matches", () => {
    expect(highlightSearchText("Open settings", "setings")).toEqual([
      { matched: false, text: "Open " },
      { matched: true, text: "set" },
      { matched: false, text: "t" },
      { matched: true, text: "ings" },
    ]);
    expect(highlightSearchText("Video quality", "video bitrate")).toEqual([
      { matched: true, text: "Video" },
      { matched: false, text: " quality" },
    ]);
  });

  it("allows the matching strategy to be injected", () => {
    const strategy: FuzzyMatchStrategy = {
      prepare<T>(preparedItems: readonly T[]) {
        return {
          find: () => [{
            end: 1,
            item: preparedItems[0]!,
            positions: new Set([0]),
            score: 42,
            start: 0,
          }],
        };
      },
    };

    const result = createCommandPaletteSearchIndex(items, strategy).search("anything");
    expect(result[0]?.score).toBe(42);
  });
});
