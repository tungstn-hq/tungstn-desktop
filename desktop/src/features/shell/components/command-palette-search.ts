import {
  createFuzzySearchIndex,
  highlightFuzzyText,
  type FuzzyMatchStrategy,
  type FuzzySearchIndex,
} from "@/shared/fuzzy-filter";

export interface CommandPaletteSearchItem {
  aliases: readonly string[];
  category: string;
  title: string;
}

export function createCommandPaletteSearchIndex<T extends CommandPaletteSearchItem>(
  items: readonly T[],
  strategy?: FuzzyMatchStrategy,
): FuzzySearchIndex<T> {
  return createFuzzySearchIndex(
    items,
    (item) => [
      { text: item.title },
      ...item.aliases.map((text) => ({ text, weight: 0.84 })),
      { text: item.category, weight: 0.7 },
    ],
    strategy,
  );
}

export function createSearchTextHighlighter(strategy?: FuzzyMatchStrategy) {
  return (text: string, query: string) => highlightFuzzyText(text, query, strategy);
}

export const highlightSearchText = createSearchTextHighlighter();
