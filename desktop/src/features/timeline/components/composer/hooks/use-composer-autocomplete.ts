import { useEffect, useMemo, useRef, useState } from "react";
import type { MemberInfo, Permissions } from "@/core/types";
import {
  selectPreferredEmoticonUrl,
  type EffectiveEmoticonEntry,
} from "../../emoticons/room-emoticon-utils";
import {
  bestScore,
  detectAutocompleteState,
  MAX_AUTOCOMPLETE_RESULTS,
  scoreMatch,
  type AutocompleteOption,
  type ComposerAutocompleteState,
  type ScoredAutocompleteOption,
} from "../composer-autocomplete-model";
import { defaultSlashCommandController, type SlashCommandComposerController } from "../composer-slash-commands";
import { getFrequentEmojiReactionKeys } from "./emoji-autocomplete-frequency";
import {
  defaultNativeEmojiAutocompleteSource,
  type NativeEmojiAutocompleteSource,
} from "./native-emoji-autocomplete";
export {
  detectAutocompleteState,
  optionKey,
} from "../composer-autocomplete-model";
export type {
  AutocompleteOption,
  ComposerAutocompleteState,
} from "../composer-autocomplete-model";
export type { NativeEmojiAutocompleteSource } from "./native-emoji-autocomplete";

interface UseComposerAutocompleteArgs {
  text: string;
  cursorPosition: number;
  emojiPickerOpen: boolean;
  customEmojiEntries: EffectiveEmoticonEntry[];
  members: MemberInfo[];
  membersLoading?: boolean;
  loadMembers?: () => Promise<unknown> | unknown;
  nativeEmojiSource?: NativeEmojiAutocompleteSource;
  commands?: SlashCommandComposerController;
  permissions?: Permissions | null;
}

interface UseComposerAutocompleteResult {
  autocompleteState: ComposerAutocompleteState | null;
  autocompleteOptions: AutocompleteOption[];
  isAutocompleteOpen: boolean;
  isAutocompletePending: boolean;
}

function getCustomEmoticonOptionByShortcode(
  customEmojiEntries: EffectiveEmoticonEntry[],
  shortcode: string,
): AutocompleteOption | null {
  const entry = customEmojiEntries.find((candidate) => candidate.emoticon.shortcode === shortcode);
  if (!entry) return null;

  return {
    kind: "emoji",
    label: entry.emoticon.shortcode,
    slug: `:${entry.emoticon.shortcode}:`,
    meta: entry.pack.name,
    icon: selectPreferredEmoticonUrl(entry.emoticon),
  };
}

function buildFrequentEmojiAutocompleteOptions(
  customEmojiEntries: EffectiveEmoticonEntry[],
  nativeEmojiSource: NativeEmojiAutocompleteSource,
): AutocompleteOption[] {
  const roomEmoticonMap = new Map(
    customEmojiEntries.map((entry) => [entry.emoticon.shortcode, entry.emoticon] as const),
  );

  return getFrequentEmojiReactionKeys({
    limit: MAX_AUTOCOMPLETE_RESULTS,
    roomEmoticonMap,
  })
    .map((reactionKey) => {
      const shortcodeMatch = reactionKey.match(/^:([A-Za-z0-9_+\-]+):$/);
      if (shortcodeMatch) {
        return getCustomEmoticonOptionByShortcode(customEmojiEntries, shortcodeMatch[1] ?? "");
      }

      return nativeEmojiSource.optionByNative(reactionKey);
    })
    .filter((option): option is AutocompleteOption => option !== null);
}

function buildEmojiAutocompleteOptions(
  state: ComposerAutocompleteState,
  customEmojiEntries: EffectiveEmoticonEntry[],
  nativeEmojiSource: NativeEmojiAutocompleteSource,
  nativeEmojiOptions?: ScoredAutocompleteOption[],
): AutocompleteOption[] {
  if (!state.query.trim()) return buildFrequentEmojiAutocompleteOptions(customEmojiEntries, nativeEmojiSource);

  const scoredNativeEmojiOptions = nativeEmojiOptions ?? nativeEmojiSource.defaultOptions(state);
  const customOptions: ScoredAutocompleteOption[] = customEmojiEntries
    .map((entry) => ({
      option: {
        kind: "emoji" as const,
        label: entry.emoticon.shortcode,
        slug: `:${entry.emoticon.shortcode}:`,
        meta: entry.pack.name,
        icon: selectPreferredEmoticonUrl(entry.emoticon),
      },
      score: bestScore([
        entry.emoticon.shortcode,
        entry.emoticon.display_name ?? "",
        entry.emoticon.body ?? "",
        entry.pack.name,
      ], state.query),
      source: "custom" as const,
      order: 0,
    }))
    .filter((item) => item.score < 1000);

  return [...customOptions, ...scoredNativeEmojiOptions]
    .sort((a, b) => {
      if (a.score !== b.score) return a.score - b.score;
      if (a.source !== b.source) return a.source === "custom" ? -1 : 1;
      if (a.source === "native" && b.source === "native") return a.order - b.order;
      return a.option.label.localeCompare(b.option.label);
    })
    .map((item) => item.option)
    .slice(0, MAX_AUTOCOMPLETE_RESULTS);
}

export function buildAutocompleteOptions(
  state: ComposerAutocompleteState | null,
  customEmojiEntries: EffectiveEmoticonEntry[],
  members: MemberInfo[],
  nativeEmojiSourceOrOptions: NativeEmojiAutocompleteSource | ScoredAutocompleteOption[] =
    defaultNativeEmojiAutocompleteSource,
  nativeEmojiOptions?: ScoredAutocompleteOption[],
  commands = defaultSlashCommandController,
  permissions?: Permissions | null,
): AutocompleteOption[] {
  if (!state) return [];

  const nativeEmojiSource = Array.isArray(nativeEmojiSourceOrOptions)
    ? defaultNativeEmojiAutocompleteSource
    : nativeEmojiSourceOrOptions;
  const resolvedNativeEmojiOptions = Array.isArray(nativeEmojiSourceOrOptions)
    ? nativeEmojiSourceOrOptions
    : nativeEmojiOptions;

  if (state.kind === "emoji") {
    return buildEmojiAutocompleteOptions(state, customEmojiEntries, nativeEmojiSource, resolvedNativeEmojiOptions);
  }

  if (state.kind === "mention") {
    return members
      .map((member) => ({
        kind: "mention" as const,
        label: member.display_name?.trim() || member.user_id,
        slug: `${member.user_id}`,
        meta: member.user_id,
        icon: member.avatar_url,
      }))
      .filter((option) => {
        const label = option.label.toLowerCase();
        const meta = option.meta?.toLowerCase() ?? "";
        const query = state.query.toLowerCase();
        return !query || label.includes(query) || meta.includes(query);
      })
      .sort((a, b) => {
        const scoreA = Math.min(scoreMatch(a.label, state.query), scoreMatch(a.meta ?? "", state.query));
        const scoreB = Math.min(scoreMatch(b.label, state.query), scoreMatch(b.meta ?? "", state.query));
        if (scoreA !== scoreB) return scoreA - scoreB;
        return a.label.localeCompare(b.label);
      })
      .slice(0, MAX_AUTOCOMPLETE_RESULTS);
  }

  return commands.listCommands()
    .filter((command) => !command.requiredPermission || !permissions || permissions[command.requiredPermission])
    .map((command) => ({
      option: {
        kind: "command" as const,
        label: command.name,
        slug: `/${command.name}`,
        description: command.description,
        meta: commands.formatUsage(command),
        icon: null,
      },
      score: bestScore([...command.searchLabels, `/${command.name}`], state.query),
    }))
    .filter((item) => item.score < 1000)
    .sort((a, b) => {
      if (a.score !== b.score) return a.score - b.score;
      return a.option.label.localeCompare(b.option.label);
    })
    .map((item) => item.option)
    .slice(0, MAX_AUTOCOMPLETE_RESULTS);
}

export function useComposerAutocomplete({
  text,
  cursorPosition,
  emojiPickerOpen,
  customEmojiEntries,
  members,
  membersLoading = false,
  loadMembers,
  nativeEmojiSource = defaultNativeEmojiAutocompleteSource,
  commands = defaultSlashCommandController,
  permissions = null,
}: UseComposerAutocompleteArgs): UseComposerAutocompleteResult {
  const searchRunRef = useRef(0);
  const [nativeEmojiOptions, setNativeEmojiOptions] = useState<ScoredAutocompleteOption[]>([]);
  const [isAutocompletePending, setIsAutocompletePending] = useState(false);
  const autocompleteState = useMemo(
    () => detectAutocompleteState(text, cursorPosition),
    [cursorPosition, text],
  );

  useEffect(() => {
    searchRunRef.current += 1;
    const runId = searchRunRef.current;

    if (autocompleteState?.kind !== "emoji") {
      setNativeEmojiOptions([]);
      setIsAutocompletePending(false);
      return;
    }

    if (!autocompleteState.query.trim()) {
      setNativeEmojiOptions([]);
      setIsAutocompletePending(false);
      return;
    }

    setIsAutocompletePending(true);
    setNativeEmojiOptions([]);

    void nativeEmojiSource.search(autocompleteState)
      .then((options) => {
        if (searchRunRef.current !== runId) return;
        setNativeEmojiOptions(options);
        setIsAutocompletePending(false);
      })
      .catch((error) => {
        console.error("Failed to search emoji autocomplete", error);
        if (searchRunRef.current !== runId) return;
        setNativeEmojiOptions([]);
        setIsAutocompletePending(false);
      });
  }, [autocompleteState, nativeEmojiSource]);

  useEffect(() => {
    if (autocompleteState?.kind !== "mention") return;
    void loadMembers?.();
  }, [autocompleteState?.kind, autocompleteState?.query, loadMembers]);

  const autocompleteOptions = useMemo(
    () => buildAutocompleteOptions(
      autocompleteState,
      customEmojiEntries,
      members,
      nativeEmojiSource,
      autocompleteState?.kind === "emoji" ? nativeEmojiOptions : undefined,
      commands,
      permissions,
    ),
    [autocompleteState, commands, customEmojiEntries, members, nativeEmojiOptions, nativeEmojiSource, permissions],
  );
  const isMentionAutocompletePending =
    autocompleteState?.kind === "mention" && membersLoading && autocompleteOptions.length === 0;
  const isAutocompleteOpen = !emojiPickerOpen && autocompleteOptions.length > 0;

  return {
    autocompleteState,
    autocompleteOptions,
    isAutocompleteOpen,
    isAutocompletePending: !emojiPickerOpen && (isAutocompletePending || isMentionAutocompletePending),
  };
}
