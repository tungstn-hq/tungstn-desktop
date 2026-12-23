import type { ComposerCustomEmoji, ComposerRichTextContext } from "../types";

export function createComposerRichTextTestContext({
    members = new Map(),
    customEmoji = new Map(),
    normalizeUrl = (rawUrl: string) => {
        try {
            return new URL(rawUrl).toString();
        } catch {
            return null;
        }
    },
}: {
    members?: ComposerRichTextContext["membersByUserId"];
    customEmoji?: ReadonlyMap<string, ComposerCustomEmoji>;
    normalizeUrl?: (rawUrl: string) => string | null;
} = {}): ComposerRichTextContext {
    return {
        membersByUserId: members,
        customEmojiByShortcode: customEmoji,
        normalizeUrl,
    };
}
