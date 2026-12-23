import emojiMartData from "@emoji-mart/data";
import type { EmojiMartData } from "@emoji-mart/data";
import { init as initEmojiMart, SearchIndex } from "emoji-mart";
import {
  bestScore,
  MAX_AUTOCOMPLETE_RESULTS,
  scoreMatch,
  type AutocompleteOption,
  type ComposerAutocompleteState,
  type ScoredAutocompleteOption,
} from "../composer-autocomplete-model";

interface NativeEmojiAutocompleteEntry {
  id: string;
  name: string;
  native: string;
  aliases: string[];
  emoticons: string[];
  searchLabels: string[];
  order: number;
}

export interface NativeEmojiAutocompleteSource {
  defaultOptions(state: ComposerAutocompleteState): ScoredAutocompleteOption[];
  optionByNative(native: string): AutocompleteOption | null;
  search(state: ComposerAutocompleteState): Promise<ScoredAutocompleteOption[]>;
}

function bestNativeEmojiLabel(entry: NativeEmojiAutocompleteEntry, query: string): string {
  if (!query) return entry.id;

  return [entry.id, ...entry.aliases]
    .map((label) => ({
      label,
      score: Math.min(...emojiQueryVariants(query).map((variant) => scoreMatch(label, variant))),
    }))
    .sort((a, b) => {
      if (a.score !== b.score) return a.score - b.score;
      return a.label.localeCompare(b.label);
    })[0]?.label ?? entry.id;
}

function emojiQueryVariants(query: string): string[] {
  const trimmed = query.trim();
  if (!trimmed) return [query];
  const unprefixed = trimmed.replace(/^:+/, "");
  return [...new Set([trimmed, unprefixed, `:${unprefixed}`].filter(Boolean))];
}

function emojiMartSearchQueries(query: string): string[] {
  return emojiQueryVariants(query)
    .map(normalizeEmojiMartSearchQuery)
    .filter((item) => item.length > 0);
}

function isExactNativeEmoticonMatch(entry: NativeEmojiAutocompleteEntry, query: string): boolean {
  const trimmed = query.trim();
  const fullToken = trimmed.startsWith(":") ? trimmed : `:${trimmed}`;
  if (fullToken.length <= 1) return false;
  return entry.emoticons.some((emoticon) => scoreMatch(emoticon, fullToken) === 0);
}

function bestNativeEmojiScore(entry: NativeEmojiAutocompleteEntry, query: string): number {
  if (isExactNativeEmoticonMatch(entry, query)) return -1;
  return Math.min(...emojiQueryVariants(query).map((variant) => bestScore(entry.searchLabels, variant)));
}

function normalizeEmojiMartSearchQuery(query: string): string {
  return query.trim().replace(/[_-]+/g, " ").trim();
}

function nativeEmojiOption(entry: NativeEmojiAutocompleteEntry, query: string, order: number): ScoredAutocompleteOption {
  return {
    option: {
      kind: "emoji" as const,
      label: bestNativeEmojiLabel(entry, query),
      slug: entry.native,
      meta: entry.name,
      icon: null,
      native: entry.native,
    },
    score: bestNativeEmojiScore(entry, query),
    source: "native" as const,
    order,
  };
}

export class EmojiMartNativeEmojiAutocompleteSource implements NativeEmojiAutocompleteSource {
  private readonly data: EmojiMartData;

  private entries: NativeEmojiAutocompleteEntry[] | null = null;

  private entriesById: Map<string, NativeEmojiAutocompleteEntry> | null = null;

  private entriesByNative: Map<string, NativeEmojiAutocompleteEntry> | null = null;

  private searchIndexInit: Promise<void> | null = null;

  constructor(data: EmojiMartData = emojiMartData as EmojiMartData) {
    this.data = data;
  }

  defaultOptions(state: ComposerAutocompleteState): ScoredAutocompleteOption[] {
    return this.getEntries()
      .map((entry) => nativeEmojiOption(entry, state.query, entry.order))
      .filter((item) => item.score < 1000);
  }

  optionByNative(native: string): AutocompleteOption | null {
    const entry = this.getEntryByNative(native);
    return entry ? nativeEmojiOption(entry, "", entry.order).option : null;
  }

  async search(state: ComposerAutocompleteState): Promise<ScoredAutocompleteOption[]> {
    if (!state.query.trim()) return this.defaultOptions(state);

    await this.ensureSearchIndex();
    const searchResults = await Promise.all(
      emojiMartSearchQueries(state.query).map((query) => SearchIndex.search(query, {
        maxResults: MAX_AUTOCOMPLETE_RESULTS * 4,
        caller: "Tungstn composer emoji autocomplete",
      })),
    );
    const seen = new Set<string>();
    let order = 0;

    return searchResults
      .flatMap((results) => (Array.isArray(results) ? results : []))
      .map((result) => {
        const id = typeof result?.id === "string" ? result.id : "";
        const entry = id ? this.getEntryById(id) : null;
        if (!entry || seen.has(entry.id)) return null;
        seen.add(entry.id);
        return nativeEmojiOption(entry, state.query, order++);
      })
      .filter((item): item is ScoredAutocompleteOption => item !== null)
      .sort((a, b) => {
        if (a.score !== b.score) return a.score - b.score;
        return a.order - b.order;
      });
  }

  private getEntries(): NativeEmojiAutocompleteEntry[] {
    if (this.entries) return this.entries;

    const aliasesByEmojiId = new Map<string, string[]>();
    for (const [alias, emojiId] of Object.entries(this.data.aliases)) {
      const aliases = aliasesByEmojiId.get(emojiId) ?? [];
      aliases.push(alias);
      aliasesByEmojiId.set(emojiId, aliases);
    }

    const entries: NativeEmojiAutocompleteEntry[] = [];
    const seen = new Set<string>();
    const addEmoji = (emojiId: string) => {
      if (seen.has(emojiId)) return;
      const emoji = this.data.emojis[emojiId];
      const native = emoji?.skins[0]?.native;
      if (!emoji || !native) return;

      seen.add(emojiId);
      const aliases = aliasesByEmojiId.get(emojiId)?.sort((a, b) => a.localeCompare(b)) ?? [];
      const emoticons = emoji.emoticons ?? [];
      entries.push({
        id: emoji.id,
        name: emoji.name,
        native,
        aliases,
        emoticons,
        searchLabels: [
          emoji.id,
          emoji.name,
          ...aliases,
          ...emoji.keywords,
          ...emoticons,
        ],
        order: entries.length,
      });
    };

    for (const category of this.data.categories) {
      for (const emojiId of category.emojis) addEmoji(emojiId);
    }
    for (const emojiId of Object.keys(this.data.emojis)) addEmoji(emojiId);

    this.entries = entries;
    this.entriesById = new Map(entries.map((entry) => [entry.id, entry]));
    this.entriesByNative = new Map(entries.map((entry) => [entry.native, entry]));
    return entries;
  }

  private getEntryById(id: string): NativeEmojiAutocompleteEntry | null {
    this.getEntries();
    return this.entriesById?.get(id) ?? null;
  }

  private getEntryByNative(native: string): NativeEmojiAutocompleteEntry | null {
    this.getEntries();
    return this.entriesByNative?.get(native) ?? null;
  }

  private ensureSearchIndex(): Promise<void> {
    this.searchIndexInit ??= initEmojiMart({
      data: this.data,
      set: "native",
      locale: "en",
    }).then(() => undefined);
    return this.searchIndexInit;
  }
}

export const defaultNativeEmojiAutocompleteSource = new EmojiMartNativeEmojiAutocompleteSource();
