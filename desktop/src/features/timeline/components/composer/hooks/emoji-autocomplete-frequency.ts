import { getEmojiMartFrequentReactionKeys } from "../../emoji-mart-frequent";

type FrequentEmojiReactionKeysArgs = Parameters<typeof getEmojiMartFrequentReactionKeys>[0];

export function getFrequentEmojiReactionKeys(args: FrequentEmojiReactionKeysArgs): string[] {
  return getEmojiMartFrequentReactionKeys(args);
}
