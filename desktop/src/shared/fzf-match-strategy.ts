import { Fzf } from "fzf";
import type {
  FuzzyMatchStrategy,
  FuzzyStrategyMatch,
} from "./fuzzy-match-strategy";

export const fzfMatchStrategy: FuzzyMatchStrategy = {
  prepare<T>(items: readonly T[], selectText: (item: T) => string) {
    const candidates = items.map((item) => ({ item, text: selectText(item) }));
    const finder = createFzf(candidates);

    return {
      find(query): readonly FuzzyStrategyMatch<T>[] {
        return finder.find(query).map((match) => ({
          ...match,
          item: match.item.item,
        }));
      },
    };
  },
};

interface FzfCandidate<T> {
  item: T;
  text: string;
}

function createFzf<T>(
  items: readonly FzfCandidate<T>[],
): Fzf<readonly FzfCandidate<T>[]> {
  return new Fzf(items, {
    casing: "smart-case",
    fuzzy: "v2",
    normalize: true,
    selector: (candidate) => candidate.text,
  });
}
