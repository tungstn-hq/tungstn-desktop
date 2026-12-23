import type { MemberInfo } from "@/core/types";
import { cleanComposerSource } from "../url-cleanup/composer-url-cleanup";
import { DEFAULT_URL_CLEANUP_POLICY, type UrlCleanupPolicy } from "../url-cleanup/policy";
import { createMarkdownItComposerRichTextDriver } from "./markdown-it-driver";
import type {
    ComposerCustomEmoji,
    ComposerMessagePayload,
    ComposerRichTextContext,
    ComposerRichTextDriver,
} from "./types";

interface ComposerCustomEmojiEntry {
    emoticon: {
        shortcode?: string | null;
        url?: string | null;
        image?: {
            url?: string | null;
        } | null;
        display_name?: string | null;
        body?: string | null;
        [key: string]: unknown;
    };
}

export interface BuildComposerMessagePayloadOptions {
    driver?: ComposerRichTextDriver;
    normalizeUrl?: (rawUrl: string) => string | null;
    urlCleanupPolicy?: UrlCleanupPolicy;
}

const defaultComposerRichTextDriver = createMarkdownItComposerRichTextDriver();

function defaultNormalizeUrl(rawUrl: string): string | null {
    let parsed: URL;
    try {
        parsed = new URL(rawUrl);
    } catch {
        return null;
    }

    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.toString();
}

function buildMembersByUserId(members: readonly MemberInfo[]): ComposerRichTextContext["membersByUserId"] {
    return new Map(
        members.map((member) => [
            member.user_id,
            { label: member.display_name?.trim() || member.user_id },
        ]),
    );
}

function isPortableEmoticonUrl(value: string | null | undefined): value is string {
    return Boolean(value?.trim().toLowerCase().startsWith("mxc://"));
}

export function buildSendSafeCustomEmojiMap(
    entries: readonly ComposerCustomEmojiEntry[],
): Map<string, ComposerCustomEmoji> {
    const map = new Map<string, ComposerCustomEmoji>();

    for (const entry of entries) {
        const shortcode = entry.emoticon.shortcode?.trim();
        const url = (entry.emoticon.image?.url ?? entry.emoticon.url)?.trim();
        if (!shortcode || map.has(shortcode) || !isPortableEmoticonUrl(url)) continue;

        map.set(shortcode, {
            shortcode,
            url,
            title: `:${shortcode}:`,
        });
    }

    return map;
}

export function composerBodyMayContainMention(body: string): boolean {
    return body.includes("@");
}

export function buildComposerMessagePayload(
    body: string,
    members: readonly MemberInfo[],
    customEmoji: ReadonlyMap<string, ComposerCustomEmoji> = new Map(),
    options: BuildComposerMessagePayloadOptions = {},
): ComposerMessagePayload {
    const driver = options.driver ?? defaultComposerRichTextDriver;
    const context: ComposerRichTextContext = {
        membersByUserId: buildMembersByUserId(members),
        customEmojiByShortcode: customEmoji,
        normalizeUrl: options.normalizeUrl ?? defaultNormalizeUrl,
    };
    const source = cleanComposerSource(body, options.urlCleanupPolicy ?? DEFAULT_URL_CLEANUP_POLICY);
    const document = driver.parse(source, context);

    return {
        body: driver.renderPlain(document),
        formattedBody: driver.renderHtml(document),
        mentionedUserIds: driver.collectMentionedUserIds(document),
    };
}
