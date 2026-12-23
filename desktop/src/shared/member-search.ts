import type { MemberInfo } from "@/core/types";
import type { FuzzyHighlightPart } from "@/shared/fuzzy-filter";
import type {
  FuzzyMatchStrategy,
  FuzzyStrategyMatch,
  PreparedFuzzyMatchStrategy,
} from "@/shared/fuzzy-match-strategy";
import { fzfMatchStrategy } from "@/shared/fzf-match-strategy";

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const SEARCH_SEPARATORS = /[._/\\-]+/g;
const SEPARATORS_ONLY = /^[._/\\-]+$/;
const DISPLAY_NAME_WEIGHT = 2;
const LOCALPART_WEIGHT = 1;
const HOMESERVER_WEIGHT = 0.5;
const HOMESERVER_CHAR_SCORE = 16;
const HOMESERVER_START_BONUS = 16;
const HOMESERVER_BOUNDARY_BONUS = 10;

interface SplitUserId {
  hasColon: boolean;
  homeserver: string;
  homeserverStart: number;
  localpart: string;
}

interface NormalizedText {
  ends: number[];
  normalized: string;
  starts: number[];
}

interface IndexedFuzzyField {
  fieldIndex: number;
  itemIndex: number;
  mappedText: NormalizedText;
  weight: number;
}

interface IndexedMember<T extends SearchableMemberIdentity> {
  hasColon: boolean;
  homeserver: string;
  homeserverLower: string;
  itemIndex: number;
  localpart: string;
  localpartMapped: NormalizedText;
  member: T;
}

interface MemberTokenMatch {
  fieldLength: number;
  score: number;
  span: number;
  start: number;
}

interface RankedMemberResult<T extends SearchableMemberIdentity> {
  itemIndex: number;
  member: T;
  score: number;
  start: number;
  totalFieldLength: number;
  totalSpan: number;
}

type MemberSearchToken =
  | { kind: "general"; normalized: string; raw: string }
  | { kind: "mxid"; localNormalized: string; serverRaw: string };

interface HighlightRange {
  end: number;
  start: number;
}

export interface SearchableMemberIdentity {
  user_id: string;
  display_name: string | null;
}

export interface MemberSearchOutcome<T extends SearchableMemberIdentity = MemberInfo> {
  isFiltering: boolean;
  members: T[];
}

export interface MemberSearchIndex<T extends SearchableMemberIdentity = MemberInfo> {
  search(query: string): MemberSearchOutcome<T>;
}

export function splitMatrixUserId(userId: string): SplitUserId {
  const colonIndex = userId.indexOf(":");
  if (colonIndex === -1) {
    return {
      hasColon: false,
      localpart: userId,
      homeserver: "",
      homeserverStart: userId.length,
    };
  }
  return {
    hasColon: true,
    localpart: userId.slice(0, colonIndex),
    homeserver: userId.slice(colonIndex + 1),
    homeserverStart: colonIndex + 1,
  };
}

function compareMemberAlphabetically(
  left: SearchableMemberIdentity,
  right: SearchableMemberIdentity,
): number {
  const leftName = (left.display_name ?? left.user_id).toLowerCase();
  const rightName = (right.display_name ?? right.user_id).toLowerCase();
  return leftName.localeCompare(rightName) || left.user_id.localeCompare(right.user_id);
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

function normalizeOrderedToken(raw: string): string {
  return raw.normalize().replace(SEARCH_SEPARATORS, " ").trim().replace(/\s+/g, " ");
}

function hasServerCharacters(value: string): boolean {
  return value.length > 0 && !SEPARATORS_ONLY.test(value);
}

function parseMemberSearchTokens(query: string): MemberSearchToken[] {
  const rawTokens = query.trim().split(/\s+/).filter(Boolean);
  const tokens: MemberSearchToken[] = [];

  for (const raw of rawTokens) {
    const colonIndex = raw.indexOf(":");
    if (colonIndex === -1) {
      const normalized = normalizeOrderedToken(raw);
      if (normalized.length === 0) continue;
      tokens.push({ kind: "general", normalized, raw });
      continue;
    }

    const localNormalized = normalizeOrderedToken(raw.slice(0, colonIndex));
    const serverCandidate = raw.slice(colonIndex + 1);
    const serverRaw = hasServerCharacters(serverCandidate) ? serverCandidate : "";
    if (!localNormalized && !serverRaw) continue;

    tokens.push({
      kind: "mxid",
      localNormalized,
      serverRaw,
    });
  }

  return tokens;
}

function isSmartCaseSensitive(query: string): boolean {
  return query !== query.toLowerCase();
}

function lowercaseWithOffsets(text: string): NormalizedText {
  let normalized = "";
  const starts: number[] = [];
  const ends: number[] = [];
  for (const { index, segment } of GRAPHEME_SEGMENTER.segment(text)) {
    const end = index + segment.length;
    const lowered = segment.toLowerCase();
    normalized += lowered;
    for (let unitIndex = 0; unitIndex < lowered.length; unitIndex += 1) {
      starts.push(index);
      ends.push(end);
    }
  }
  return { ends, normalized, starts };
}

function homeserverBoundaryBonus(homeserver: string, start: number): number {
  if (start === 0) return HOMESERVER_START_BONUS;
  const previous = homeserver[start - 1];
  if (previous === "." || previous === "-" || previous === ":") {
    return HOMESERVER_BOUNDARY_BONUS;
  }
  return 0;
}

function findBestSubstringMatch(
  homeserver: string,
  homeserverLower: string,
  needle: string,
): { bonus: number; end: number; start: number } | null {
  if (needle.length === 0 || homeserver.length === 0) return null;

  const caseSensitive = isSmartCaseSensitive(needle);
  const searchSpace = caseSensitive ? homeserver : homeserverLower;
  const needsOffsetMap = !caseSensitive && homeserver.length !== homeserverLower.length;
  const offsetMap = needsOffsetMap ? lowercaseWithOffsets(homeserver) : null;

  let best: { bonus: number; end: number; start: number } | null = null;
  let searchFrom = 0;
  while (searchFrom <= searchSpace.length - needle.length) {
    const rawStart = searchSpace.indexOf(needle, searchFrom);
    if (rawStart === -1) break;
    const rawEnd = rawStart + needle.length;
    const mappedStart = offsetMap ? offsetMap.starts[rawStart] : rawStart;
    const mappedEnd = offsetMap ? offsetMap.ends[rawEnd - 1] : rawEnd;
    if (mappedStart !== undefined && mappedEnd !== undefined && mappedEnd > mappedStart) {
      const bonus = homeserverBoundaryBonus(homeserver, mappedStart);
      if (!best || bonus > best.bonus) {
        best = { bonus, end: mappedEnd, start: mappedStart };
        if (bonus === HOMESERVER_START_BONUS) break;
      }
    }
    searchFrom = rawStart + 1;
  }

  return best;
}

function scoreHomeserverSubstring(
  homeserver: string,
  homeserverLower: string,
  needle: string,
): MemberTokenMatch | null {
  const match = findBestSubstringMatch(homeserver, homeserverLower, needle);
  if (!match) return null;

  return {
    score: (needle.length * HOMESERVER_CHAR_SCORE + match.bonus) * HOMESERVER_WEIGHT,
    span: match.end - match.start,
    start: match.start,
    fieldLength: homeserver.length,
  };
}

function toFuzzyTokenMatch(
  result: FuzzyStrategyMatch<IndexedFuzzyField>,
): MemberTokenMatch {
  const { mappedText, weight } = result.item;
  return {
    score: result.score * weight,
    span: Math.max(0, result.end - result.start),
    start: result.start,
    fieldLength: mappedText.normalized.length,
  };
}

function compareTokenMatch(left: MemberTokenMatch, right: MemberTokenMatch): number {
  return right.score - left.score
    || left.span - right.span
    || left.start - right.start
    || left.fieldLength - right.fieldLength;
}

function compareRankedMemberResults<T extends SearchableMemberIdentity>(
  left: RankedMemberResult<T>,
  right: RankedMemberResult<T>,
): number {
  return right.score - left.score
    || left.totalSpan - right.totalSpan
    || left.start - right.start
    || left.totalFieldLength - right.totalFieldLength
    || left.itemIndex - right.itemIndex;
}

function findBestFuzzyMatches(
  results: readonly FuzzyStrategyMatch<IndexedFuzzyField>[],
): Map<number, MemberTokenMatch> {
  const matches = new Map<number, MemberTokenMatch>();
  for (const result of results) {
    const candidate = toFuzzyTokenMatch(result);
    const existing = matches.get(result.item.itemIndex);
    if (!existing || compareTokenMatch(candidate, existing) < 0) {
      matches.set(result.item.itemIndex, candidate);
    }
  }
  return matches;
}

export function createMemberSearchIndex<T extends SearchableMemberIdentity = MemberInfo>(
  members: readonly T[],
  strategy: FuzzyMatchStrategy = fzfMatchStrategy,
): MemberSearchIndex<T> {
  const sortedMembers = [...members].sort(compareMemberAlphabetically);
  const indexed: IndexedMember<T>[] = [];
  const generalFields: IndexedFuzzyField[] = [];

  for (let itemIndex = 0; itemIndex < sortedMembers.length; itemIndex += 1) {
    const member = sortedMembers[itemIndex]!;
    const split = splitMatrixUserId(member.user_id);
    const localpartMapped = normalizeTextWithOffsets(split.localpart);

    indexed.push({
      member,
      itemIndex,
      localpart: split.localpart,
      localpartMapped,
      homeserver: split.homeserver,
      homeserverLower: split.homeserver.toLowerCase(),
      hasColon: split.hasColon,
    });

    if (member.display_name) {
      const displayNameMapped = normalizeTextWithOffsets(member.display_name);
      if (displayNameMapped.normalized.length > 0) {
        generalFields.push({
          fieldIndex: 0,
          itemIndex,
          mappedText: displayNameMapped,
          weight: DISPLAY_NAME_WEIGHT,
        });
      }
    }

    if (localpartMapped.normalized.length > 0) {
      generalFields.push({
        fieldIndex: 1,
        itemIndex,
        mappedText: localpartMapped,
        weight: LOCALPART_WEIGHT,
      });
    }
  }

  const generalMatcher = strategy.prepare(
    generalFields,
    (field) => field.mappedText.normalized,
  );

  let localpartMatcher: PreparedFuzzyMatchStrategy<IndexedFuzzyField> | null = null;
  const getLocalpartMatcher = (): PreparedFuzzyMatchStrategy<IndexedFuzzyField> => {
    if (!localpartMatcher) {
      const localpartFields: IndexedFuzzyField[] = [];
      for (const entry of indexed) {
        if (entry.localpartMapped.normalized.length === 0) continue;
        localpartFields.push({
          fieldIndex: 0,
          itemIndex: entry.itemIndex,
          mappedText: entry.localpartMapped,
          weight: LOCALPART_WEIGHT,
        });
      }
      localpartMatcher = strategy.prepare(
        localpartFields,
        (field) => field.mappedText.normalized,
      );
    }
    return localpartMatcher;
  };

  function matchToken(token: MemberSearchToken): Map<number, MemberTokenMatch> {
    if (token.kind === "general") {
      const matches = findBestFuzzyMatches(generalMatcher.find(token.normalized));
      for (const entry of indexed) {
        if (!entry.hasColon) continue;
        const serverMatch = scoreHomeserverSubstring(
          entry.homeserver,
          entry.homeserverLower,
          token.raw,
        );
        if (!serverMatch) continue;
        const existing = matches.get(entry.itemIndex);
        if (!existing || compareTokenMatch(serverMatch, existing) < 0) {
          matches.set(entry.itemIndex, serverMatch);
        }
      }
      return matches;
    }

    const localMatches = token.localNormalized
      ? findBestFuzzyMatches(getLocalpartMatcher().find(token.localNormalized))
      : new Map<number, MemberTokenMatch>();
    const matches = new Map<number, MemberTokenMatch>();

    for (const entry of indexed) {
      if (!entry.hasColon) continue;

      let localMatch: MemberTokenMatch | null = null;
      if (token.localNormalized) {
        localMatch = localMatches.get(entry.itemIndex) ?? null;
        if (!localMatch) continue;
      }

      let serverMatch: MemberTokenMatch | null = null;
      if (token.serverRaw) {
        serverMatch = scoreHomeserverSubstring(
          entry.homeserver,
          entry.homeserverLower,
          token.serverRaw,
        );
        if (!serverMatch) continue;
      }

      if (localMatch && serverMatch) {
        matches.set(entry.itemIndex, {
          score: localMatch.score + serverMatch.score,
          span: localMatch.span + serverMatch.span,
          start: localMatch.start,
          fieldLength: localMatch.fieldLength + serverMatch.fieldLength,
        });
      } else if (localMatch) {
        matches.set(entry.itemIndex, localMatch);
      } else if (serverMatch) {
        matches.set(entry.itemIndex, serverMatch);
      }
    }

    return matches;
  }

  return {
    search(query: string): MemberSearchOutcome<T> {
      const tokens = parseMemberSearchTokens(query);
      if (tokens.length === 0) {
        return { isFiltering: false, members: sortedMembers };
      }

      let ranked: Map<number, RankedMemberResult<T>> | null = null;
      for (const token of tokens) {
        const tokenMatches = matchToken(token);
        if (ranked === null) {
          ranked = new Map(
            [...tokenMatches].map(([itemIndex, match]) => [
              itemIndex,
              {
                itemIndex,
                member: indexed[itemIndex]!.member,
                score: match.score,
                start: match.start,
                totalFieldLength: match.fieldLength,
                totalSpan: match.span,
              },
            ]),
          );
          continue;
        }

        for (const [itemIndex, result] of ranked) {
          const match = tokenMatches.get(itemIndex);
          if (!match) {
            ranked.delete(itemIndex);
            continue;
          }
          result.score += match.score;
          result.start += match.start;
          result.totalFieldLength += match.fieldLength;
          result.totalSpan += match.span;
        }
      }

      const matchedMembers = [...(ranked?.values() ?? [])]
        .sort(compareRankedMemberResults)
        .map((result) => result.member);

      return { isFiltering: true, members: matchedMembers };
    },
  };
}

function positionsToRanges(
  mappedText: NormalizedText,
  positions: ReadonlySet<number>,
): HighlightRange[] {
  const ranges: HighlightRange[] = [];
  for (const position of positions) {
    const start = mappedText.starts[position];
    const end = mappedText.ends[position];
    if (start !== undefined && end !== undefined) {
      ranges.push({ start, end });
    }
  }
  return ranges;
}

function collectOrderedFuzzyRanges(
  text: string,
  normalizedToken: string,
  strategy: FuzzyMatchStrategy = fzfMatchStrategy,
): HighlightRange[] {
  if (!text || !normalizedToken) return [];
  const mappedText = normalizeTextWithOffsets(text);
  if (mappedText.normalized.length === 0) return [];
  const matcher = strategy.prepare([mappedText], (candidate) => candidate.normalized);
  const first = matcher.find(normalizedToken)[0];
  if (!first) return [];
  return positionsToRanges(mappedText, first.positions);
}

function collectSubstringRanges(text: string, needle: string): HighlightRange[] {
  if (!text || !needle) return [];
  const match = findBestSubstringMatch(text, text.toLowerCase(), needle);
  if (!match) return [];
  return [{ start: match.start, end: match.end }];
}

function buildPartsFromRanges(
  text: string,
  ranges: readonly HighlightRange[],
): FuzzyHighlightPart[] {
  if (ranges.length === 0) return [{ matched: false, text }];

  const merged = [...ranges]
    .sort((left, right) => left.start - right.start)
    .reduce<HighlightRange[]>((acc, range) => {
      const previous = acc.at(-1);
      if (previous && range.start <= previous.end) {
        previous.end = Math.max(previous.end, range.end);
      } else {
        acc.push({ ...range });
      }
      return acc;
    }, []);

  const parts: FuzzyHighlightPart[] = [];
  let cursor = 0;
  for (const range of merged) {
    if (range.start > cursor) {
      parts.push({ matched: false, text: text.slice(cursor, range.start) });
    }
    parts.push({ matched: true, text: text.slice(range.start, range.end) });
    cursor = range.end;
  }
  if (cursor < text.length) {
    parts.push({ matched: false, text: text.slice(cursor) });
  }
  return parts;
}

export function highlightMemberDisplayName(
  displayName: string,
  query: string,
): FuzzyHighlightPart[] {
  const tokens = parseMemberSearchTokens(query);
  if (tokens.length === 0) return [{ matched: false, text: displayName }];

  const ranges: HighlightRange[] = [];
  for (const token of tokens) {
    if (token.kind !== "general") continue;
    ranges.push(...collectOrderedFuzzyRanges(displayName, token.normalized));
  }
  return buildPartsFromRanges(displayName, ranges);
}

export function highlightMemberUserId(
  userId: string,
  query: string,
): FuzzyHighlightPart[] {
  const tokens = parseMemberSearchTokens(query);
  if (tokens.length === 0) return [{ matched: false, text: userId }];

  const split = splitMatrixUserId(userId);
  const ranges: HighlightRange[] = [];

  for (const token of tokens) {
    if (token.kind === "general") {
      ranges.push(...collectOrderedFuzzyRanges(split.localpart, token.normalized));
      if (split.hasColon) {
        for (const range of collectSubstringRanges(split.homeserver, token.raw)) {
          ranges.push({
            start: split.homeserverStart + range.start,
            end: split.homeserverStart + range.end,
          });
        }
      }
      continue;
    }

    if (!split.hasColon) continue;
    const localRanges = token.localNormalized
      ? collectOrderedFuzzyRanges(split.localpart, token.localNormalized)
      : [];
    const serverRanges = token.serverRaw
      ? collectSubstringRanges(split.homeserver, token.serverRaw)
      : [];
    if (token.localNormalized && localRanges.length === 0) continue;
    if (token.serverRaw && serverRanges.length === 0) continue;

    ranges.push(...localRanges);
    for (const range of serverRanges) {
      ranges.push({
        start: split.homeserverStart + range.start,
        end: split.homeserverStart + range.end,
      });
    }
  }

  return buildPartsFromRanges(userId, ranges);
}
