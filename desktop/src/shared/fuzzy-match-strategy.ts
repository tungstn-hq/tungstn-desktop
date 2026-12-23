export interface FuzzyStrategyMatch<T> {
  end: number;
  item: T;
  positions: ReadonlySet<number>;
  score: number;
  start: number;
}

export interface PreparedFuzzyMatchStrategy<T> {
  find(query: string): readonly FuzzyStrategyMatch<T>[];
}

export interface FuzzyMatchStrategy {
  prepare<T>(
    items: readonly T[],
    selectText: (item: T) => string,
  ): PreparedFuzzyMatchStrategy<T>;
}
