import type {
  FuzzyMatchStrategy,
  FuzzyStrategyMatch,
} from "./fuzzy-match-strategy";
import { fzfMatchStrategy } from "./fzf-match-strategy";

export type { FuzzyMatchStrategy } from "./fuzzy-match-strategy";

export interface FuzzySearchField {
  text: string;
  weight?: number;
}

export type FuzzySearchText =
  | string
  | readonly string[]
  | readonly FuzzySearchField[];

export interface FuzzyHighlightPart {
  matched: boolean;
  text: string;
}

export interface FuzzyMatchRange {
  end: number;
  start: number;
}

export interface FuzzyFieldMatch {
  fieldIndex: number;
  ranges: FuzzyMatchRange[];
  score: number;
}

export interface FuzzySearchResult<T> {
  item: T;
  matches: FuzzyFieldMatch[];
  score: number;
}

export interface FuzzySearchIndex<T> {
  search(query: string): FuzzySearchResult<T>[];
}

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const SEARCH_SEPARATORS = /[._/\\-]+/g;

interface IndexedField {
  fieldIndex: number;
  itemIndex: number;
  mappedText: NormalizedText;
  weight: number;
}

interface NormalizedText {
  ends: number[];
  normalized: string;
  starts: number[];
}

interface RankedTermMatch extends FuzzyFieldMatch {
  fieldLength: number;
  span: number;
  start: number;
}

interface RankedSearchResult<T> extends FuzzySearchResult<T> {
  itemIndex: number;
  start: number;
  totalFieldLength: number;
  totalSpan: number;
}

export function createFuzzySearchIndex<T>(
  items: readonly T[],
  selectSearchText: (item: T) => FuzzySearchText,
  strategy: FuzzyMatchStrategy = fzfMatchStrategy,
): FuzzySearchIndex<T> {
  const fields = items.flatMap((item, itemIndex) => {
    const searchText = selectSearchText(item);
    const selectedFields: readonly (string | FuzzySearchField)[] =
      typeof searchText === "string" ? [searchText] : searchText;
    return selectedFields.flatMap(
      (field, fieldIndex): IndexedField[] => {
        const text = typeof field === "string" ? field : field.text;
        const weight = typeof field === "string" ? 1 : (field.weight ?? 1);
        const mappedText = normalizeTextWithOffsets(text);
        return mappedText.normalized.length === 0
          ? []
          : [{ fieldIndex, itemIndex, mappedText, weight }];
      },
    );
  });
  const matcher = strategy.prepare(fields, (field) => field.mappedText.normalized);

  return {
    search(query) {
      const terms = normalizeQueryTerms(query);
      if (terms.length === 0) {
        return items.map((item) => ({ item, matches: [], score: 0 }));
      }

      let rankedResults: Map<number, RankedSearchResult<T>> | null = null;

      for (const term of terms) {
        const bestMatches = findBestMatchesByItem(matcher.find(term));
        if (rankedResults === null) {
          rankedResults = new Map(
            [...bestMatches].map(([itemIndex, match]) => {
              return [itemIndex, createRankedResult(items[itemIndex]!, itemIndex, match)];
            }),
          );
          continue;
        }

        for (const [itemIndex, result] of rankedResults) {
          const match = bestMatches.get(itemIndex);
          if (!match) {
            rankedResults.delete(itemIndex);
            continue;
          }
          result.matches.push(match);
          result.score += match.score;
          result.start += match.start;
          result.totalFieldLength += match.fieldLength;
          result.totalSpan += match.span;
        }
      }

      return [...(rankedResults?.values() ?? [])]
        .sort(compareRankedResults)
        .map(({ item, matches, score }) => ({ item, matches, score }));
    },
  };
}

export function searchByFuzzyQuery<T>(
  items: readonly T[],
  query: string,
  selectSearchText: (item: T) => FuzzySearchText,
  strategy: FuzzyMatchStrategy = fzfMatchStrategy,
): FuzzySearchResult<T>[] {
  return createFuzzySearchIndex(items, selectSearchText, strategy).search(query);
}

export function filterByFuzzyQuery<T>(
  items: readonly T[],
  query: string,
  selectSearchText: (item: T) => FuzzySearchText,
  strategy: FuzzyMatchStrategy = fzfMatchStrategy,
): T[] {
  return searchByFuzzyQuery(items, query, selectSearchText, strategy).map(({ item }) => item);
}

export function highlightFuzzyText(
  text: string,
  query: string,
  strategy: FuzzyMatchStrategy = fzfMatchStrategy,
): FuzzyHighlightPart[] {
  const terms = normalizeQueryTerms(query);
  if (terms.length === 0) return [{ matched: false, text }];

  const mappedText = normalizeTextWithOffsets(text);
  const field: IndexedField = {
    fieldIndex: 0,
    itemIndex: 0,
    mappedText,
    weight: 1,
  };
  const matcher = strategy.prepare([field], (candidate) => candidate.mappedText.normalized);
  const ranges = mergeRanges(
    terms.flatMap((term) => {
      const result = matcher.find(term)[0];
      return result ? positionsToRanges(mappedText, result.positions) : [];
    }),
  );
  if (ranges.length === 0) return [{ matched: false, text }];

  const parts: FuzzyHighlightPart[] = [];
  let cursor = 0;
  for (const range of ranges) {
    if (range.start > cursor) {
      parts.push({ matched: false, text: text.slice(cursor, range.start) });
    }
    parts.push({ matched: true, text: text.slice(range.start, range.end) });
    cursor = range.end;
  }
  if (cursor < text.length) parts.push({ matched: false, text: text.slice(cursor) });
  return parts;
}

function findBestMatchesByItem(
  results: readonly FuzzyStrategyMatch<IndexedField>[],
): Map<number, RankedTermMatch> {
  const matches = new Map<number, RankedTermMatch>();
  for (const result of results) {
    const candidate = toRankedTermMatch(result);
    const current = matches.get(result.item.itemIndex);
    if (!current || compareTermMatches(candidate, current) < 0) {
      matches.set(result.item.itemIndex, candidate);
    }
  }
  return matches;
}

function toRankedTermMatch(result: FuzzyStrategyMatch<IndexedField>): RankedTermMatch {
  const { fieldIndex, mappedText, weight } = result.item;
  return {
    fieldIndex,
    fieldLength: mappedText.normalized.length,
    ranges: positionsToRanges(mappedText, result.positions),
    score: result.score * weight,
    span: result.end - result.start,
    start: result.start,
  };
}

function createRankedResult<T>(
  item: T,
  itemIndex: number,
  match: RankedTermMatch,
): RankedSearchResult<T> {
  return {
    item,
    itemIndex,
    matches: [match],
    score: match.score,
    start: match.start,
    totalFieldLength: match.fieldLength,
    totalSpan: match.span,
  };
}

function compareTermMatches(left: RankedTermMatch, right: RankedTermMatch): number {
  return right.score - left.score
    || left.span - right.span
    || left.start - right.start
    || left.fieldLength - right.fieldLength
    || left.fieldIndex - right.fieldIndex;
}

function compareRankedResults<T>(
  left: RankedSearchResult<T>,
  right: RankedSearchResult<T>,
): number {
  return right.score - left.score
    || left.totalSpan - right.totalSpan
    || left.start - right.start
    || left.totalFieldLength - right.totalFieldLength
    || left.itemIndex - right.itemIndex;
}

function normalizeQueryTerms(query: string): string[] {
  return normalizeTextWithOffsets(query).normalized.split(/\s+/).filter(Boolean);
}

function normalizeTextWithOffsets(text: string): NormalizedText {
  let normalized = "";
  const starts: number[] = [];
  const ends: number[] = [];
  for (const { index, segment } of GRAPHEME_SEGMENTER.segment(text)) {
    const end = index + segment.length;
    const normalizedSegment = segment.normalize().replace(SEARCH_SEPARATORS, " ");

    normalized += normalizedSegment;
    for (let unitIndex = 0; unitIndex < normalizedSegment.length; unitIndex += 1) {
      starts.push(index);
      ends.push(end);
    }
  }

  return { ends, normalized, starts };
}

function positionsToRanges(
  mappedText: NormalizedText,
  positions: ReadonlySet<number>,
): FuzzyMatchRange[] {
  return mergeRanges(
    [...positions].flatMap((position) => {
      const start = mappedText.starts[position];
      const end = mappedText.ends[position];
      return start === undefined || end === undefined ? [] : [{ end, start }];
    }),
  );
}

function mergeRanges(ranges: readonly FuzzyMatchRange[]): FuzzyMatchRange[] {
  return [...ranges]
    .sort((left, right) => left.start - right.start)
    .reduce<FuzzyMatchRange[]>((merged, range) => {
      const previous = merged.at(-1);
      if (previous && range.start <= previous.end) {
        previous.end = Math.max(previous.end, range.end);
      } else {
        merged.push({ ...range });
      }
      return merged;
    }, []);
}
