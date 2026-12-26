import { useUrlCleanupPolicy } from "../model/url-cleanup/use-url-cleanup-policy";
import { memo, useMemo } from "react";
import { renderTextWithEmoticonsToHtml, type RenderedEmoticon } from "../components/emoticons/emoticon-rendering";
import {
    getEmojiOnlyHtmlCount,
    getEmojiOnlyTextCount,
    hasNativeInlineEmojiText,
    NATIVE_INLINE_EMOJI_LINE_CLASSNAMES,
} from "../rich-text/emoji";
import type { MentionContext } from "../rich-text/process-mentions";
import { cn } from "@/lib/utils";
import { useClientStore } from "@/stores/client-store";
import { extractFirstSupportedOEmbedUrlFromHtml } from "./url-preview-utils";
import { LinkPreview } from "./text/link-preview";
import { formattedBodyLooksLikePlainText, renderMessageBody } from "./text/message-body-renderer";
import {
    EMOJI_ONLY_MESSAGE_CLASSNAMES,
    renderNativeInlineEmojiText,
    renderNativeLargeEmojiText,
    shouldRenderLargeEmoji,
} from "./text/native-emoji-text";
import { extractStandaloneRemoteGifUrl, standaloneRemoteAnimatedImage } from "./text/remote-animated-image";
import { RemoteImagePreview } from "./text/remote-image-preview";
import { RichTextContent } from "./text/rich-text-content";

// ── TextMessage ────────────────────────────────────────────────────────────

interface TextMessageProps {
    clientId: string;
    roomId: string;
    eventId: string;
    body: string;
    formattedBody: string | null;
    format?: string | null;
    autoplayGifs: boolean;
    collapseImagesByDefault: boolean;
    previewMedia: boolean;
    previewUrls: boolean;
    autoLoadRemoteGifLinks?: boolean;
    roomEmoticonMap: ReadonlyMap<string, RenderedEmoticon>;
    mentionedUserIds: readonly string[];
    roomMention: boolean;
    undelivered?: boolean;
}

export const TextMessage = memo(function TextMessage({
    clientId,
    roomId,
    eventId,
    body,
    formattedBody,
    format,
    autoplayGifs,
    collapseImagesByDefault,
    previewMedia,
    previewUrls,
    autoLoadRemoteGifLinks = false,
    roomEmoticonMap,
    mentionedUserIds,
    roomMention,
    undelivered = false,
}: TextMessageProps) {
    const { policy: urlCleanupPolicy, isLoading: urlCleanupLoading } = useUrlCleanupPolicy(clientId);
    const selfUserId = useClientStore((s) => s.myProfile?.user_id ?? null);
    const mentionCtx: MentionContext = useMemo(
        () => ({ selfUserId, mentionedUserIds, roomMention }),
        [selfUserId, mentionedUserIds, roomMention],
    );
    const emoticonHtml = useMemo(
        () => renderTextWithEmoticonsToHtml(body, roomEmoticonMap),
        [body, roomEmoticonMap],
    );
    const hasUsableFormattedBody = format === "org.matrix.custom.html"
        && Boolean(formattedBody)
        && !formattedBodyLooksLikePlainText(body, formattedBody);
    const renderedBody = useMemo(
        () => renderMessageBody({
            urlCleanupPolicy,
            cachePrefix: "text",
            eventId,
            body,
            formattedBody,
            format,
            fallbackEmoticonHtml: emoticonHtml,
            mentionCtx,
        }),
        [body, emoticonHtml, eventId, format, formattedBody, mentionCtx, urlCleanupPolicy],
    );
    const largeEmoji = useMemo(
        () => shouldRenderLargeEmoji(renderedBody.kind === "rich" ? getEmojiOnlyHtmlCount(renderedBody.html) : getEmojiOnlyTextCount(body)),
        [body, renderedBody],
    );
    const hasNativeInlineEmoji = useMemo(
        () => renderedBody.kind === "plain" && !largeEmoji && hasNativeInlineEmojiText(body),
        [largeEmoji, body, renderedBody.kind],
    );
    const embeddedGifUrl = useMemo(
        () => (previewUrls && previewMedia && !hasUsableFormattedBody && !emoticonHtml ? extractStandaloneRemoteGifUrl(body) : null),
        [body, emoticonHtml, hasUsableFormattedBody, previewMedia, previewUrls],
    );
    const previewUrl = useMemo(() => {
        if (!previewUrls || urlCleanupLoading || standaloneRemoteAnimatedImage(body)) return null;
        if (renderedBody.kind !== "rich") return null;
        return extractFirstSupportedOEmbedUrlFromHtml(renderedBody.html);
    }, [body, previewUrls, renderedBody, urlCleanupLoading]);
    const textSizeClassName = largeEmoji
        ? EMOJI_ONLY_MESSAGE_CLASSNAMES
        : "text-sm leading-relaxed";

    if (embeddedGifUrl) {
        return (
            <RemoteImagePreview
                key={JSON.stringify([clientId, roomId, eventId, embeddedGifUrl])}
                clientId={clientId}
                url={embeddedGifUrl}
                autoplayGifs={autoplayGifs}
                collapseImagesByDefault={collapseImagesByDefault}
                autoLoadRemoteGifLinks={autoLoadRemoteGifLinks}
            />
        );
    }

    if (renderedBody.kind === "rich") {
        const linkTone = undelivered ? "[&_a]:text-destructive" : "[&_a]:text-primary";
        const textTone = undelivered ? "text-destructive" : "text-foreground";
        return (
            <div>
                <RichTextContent
                    clientId={clientId}
                    roomId={roomId}
                    html={renderedBody.html}
                    roomEmoticonMap={roomEmoticonMap}
                    autoplayGifs={autoplayGifs}
                    className={`rich-text wrap-break-word ${textSizeClassName} ${textTone} [&_a]:cursor-pointer ${linkTone} [&_a]:underline-offset-[1px] [&_a]:decoration-current [&_a]:[text-decoration-skip-ink:auto] [&_a]:[text-decoration-thickness:from-font] [&_a]:no-underline [&_a:hover]:underline [&_blockquote]:border-l-2 [&_blockquote]:border-muted-foreground/30 [&_blockquote]:pl-3 [&_blockquote]:text-muted-foreground [&_code]:rounded [&_code]:bg-muted [&_code]:px-1 [&_code]:py-0.5 [&_code]:text-xs [&_pre]:rounded-md [&_pre]:bg-muted [&_pre]:p-3 [&_pre]:py-1 [&_pre]:text-xs`}
                />
                {previewUrl ? <LinkPreview key={`${clientId}:${previewUrl}`} clientId={clientId} url={previewUrl} /> : null}
            </div>
        );
    }

    return (
        <div>
            <p
                className={cn(
                    "break-words whitespace-pre-wrap",
                    textSizeClassName,
                    undelivered ? "text-destructive" : "text-foreground",
                    hasNativeInlineEmoji && NATIVE_INLINE_EMOJI_LINE_CLASSNAMES,
                )}
            >
                {largeEmoji ? renderNativeLargeEmojiText(renderedBody.body) : renderNativeInlineEmojiText(renderedBody.body)}
            </p>
        </div>
    );
});

// ── NoticeMessage ──────────────────────────────────────────────────────────

interface NoticeMessageProps {
    clientId: string;
    roomId: string;
    eventId: string;
    body: string;
    formattedBody: string | null;
    autoplayGifs?: boolean;
    roomEmoticonMap: ReadonlyMap<string, RenderedEmoticon>;
    mentionedUserIds: readonly string[];
    roomMention: boolean;
    undelivered?: boolean;
}

export const NoticeMessage = memo(function NoticeMessage({
    clientId,
    roomId,
    eventId,
    body,
    formattedBody,
    autoplayGifs = true,
    roomEmoticonMap,
    mentionedUserIds,
    roomMention,
    undelivered = false,
}: NoticeMessageProps) {
    const { policy: urlCleanupPolicy } = useUrlCleanupPolicy(clientId);
    const selfUserId = useClientStore((s) => s.myProfile?.user_id ?? null);
    const mentionCtx: MentionContext = useMemo(
        () => ({ selfUserId, mentionedUserIds, roomMention }),
        [selfUserId, mentionedUserIds, roomMention],
    );
    const emoticonHtml = useMemo(
        () => renderTextWithEmoticonsToHtml(body, roomEmoticonMap),
        [body, roomEmoticonMap],
    );
    const renderedBody = useMemo(
        () => renderMessageBody({
            urlCleanupPolicy,
            cachePrefix: "notice",
            eventId,
            body,
            formattedBody,
            fallbackEmoticonHtml: emoticonHtml,
            mentionCtx,
        }),
        [body, emoticonHtml, eventId, formattedBody, mentionCtx, urlCleanupPolicy],
    );
    const largeEmoji = useMemo(
        () => shouldRenderLargeEmoji(renderedBody.kind === "rich" ? getEmojiOnlyHtmlCount(renderedBody.html) : getEmojiOnlyTextCount(body)),
        [body, renderedBody],
    );
    const hasNativeInlineEmoji = useMemo(
        () => renderedBody.kind === "plain" && !largeEmoji && hasNativeInlineEmojiText(body),
        [largeEmoji, body, renderedBody.kind],
    );
    let textStyleClassName = `text-sm italic leading-relaxed ${undelivered ? "text-destructive" : "text-muted-foreground"}`;
    if (largeEmoji) {
        textStyleClassName = `${EMOJI_ONLY_MESSAGE_CLASSNAMES} not-italic text-foreground`;
    }

    if (renderedBody.kind === "rich") {
        const linkTone = undelivered ? "[&_a]:text-destructive" : "[&_a]:text-primary";
        return (
            <RichTextContent
                clientId={clientId}
                roomId={roomId}
                html={renderedBody.html}
                roomEmoticonMap={roomEmoticonMap}
                autoplayGifs={autoplayGifs}
                className={`rich-text break-words ${textStyleClassName} [&_a]:cursor-pointer ${linkTone} [&_a]:underline-offset-[1px] [&_a]:decoration-current [&_a]:[text-decoration-skip-ink:auto] [&_a]:[text-decoration-thickness:from-font] [&_a]:no-underline [&_a:hover]:underline`}
            />
        );
    }

    return (
        <p
            className={cn(
                "break-words whitespace-pre-wrap",
                textStyleClassName,
                hasNativeInlineEmoji && NATIVE_INLINE_EMOJI_LINE_CLASSNAMES,
            )}
        >
            {largeEmoji ? renderNativeLargeEmojiText(renderedBody.body) : renderNativeInlineEmojiText(renderedBody.body)}
        </p>
    );
});

// ── EmoteMessage ───────────────────────────────────────────────────────────

interface EmoteMessageProps {
    clientId: string;
    roomId: string;
    eventId: string;
    senderName: string;
    body: string;
    formattedBody: string | null;
    autoplayGifs?: boolean;
    roomEmoticonMap: ReadonlyMap<string, RenderedEmoticon>;
    mentionedUserIds: readonly string[];
    roomMention: boolean;
    undelivered?: boolean;
}

export const EmoteMessage = memo(function EmoteMessage({
    clientId,
    roomId,
    eventId,
    senderName,
    body,
    formattedBody,
    autoplayGifs = true,
    roomEmoticonMap,
    mentionedUserIds,
    roomMention,
    undelivered = false,
}: EmoteMessageProps) {
    const { policy: urlCleanupPolicy } = useUrlCleanupPolicy(clientId);
    const selfUserId = useClientStore((s) => s.myProfile?.user_id ?? null);
    const mentionCtx: MentionContext = useMemo(
        () => ({ selfUserId, mentionedUserIds, roomMention }),
        [selfUserId, mentionedUserIds, roomMention],
    );
    const emoticonHtml = useMemo(
        () => renderTextWithEmoticonsToHtml(body, roomEmoticonMap),
        [body, roomEmoticonMap],
    );
    const renderedBody = useMemo(
        () => renderMessageBody({
            urlCleanupPolicy,
            cachePrefix: "emote",
            eventId,
            body,
            formattedBody,
            fallbackEmoticonHtml: emoticonHtml,
            mentionCtx,
        }),
        [body, emoticonHtml, eventId, formattedBody, mentionCtx, urlCleanupPolicy],
    );

    if (renderedBody.kind === "rich") {
        const tone = undelivered ? "text-destructive" : "text-muted-foreground";
        const linkTone = undelivered ? "[&_a]:text-destructive" : "[&_a]:text-primary";
        const hasInlineEmojiLine = hasNativeInlineEmojiText(body) || renderedBody.html.includes("<img");
        return (
            <div
                className={cn(
                    "rich-text break-words text-sm italic leading-relaxed",
                    tone,
                    hasInlineEmojiLine && "leading-6",
                )}
            >
                <span className="font-medium not-italic text-foreground">{senderName}</span>{" "}
                <RichTextContent
                    clientId={clientId}
                    roomId={roomId}
                    html={renderedBody.html}
                    roomEmoticonMap={roomEmoticonMap}
                    autoplayGifs={autoplayGifs}
                    className={`[&_a]:cursor-pointer ${linkTone} [&_a]:underline-offset-[1px] [&_a]:decoration-current [&_a]:[text-decoration-skip-ink:auto] [&_a]:[text-decoration-thickness:from-font] [&_a]:no-underline [&_a:hover]:underline [&_p:first-child]:inline inline`}
                />
            </div>
        );
    }

    const hasNativeInlineEmoji = hasNativeInlineEmojiText(body);

    return (
        <p
            className={cn(
                "break-words text-sm italic leading-relaxed",
                undelivered ? "text-destructive" : "text-muted-foreground",
                hasNativeInlineEmoji && NATIVE_INLINE_EMOJI_LINE_CLASSNAMES,
            )}
        >
            <span className="font-medium not-italic text-foreground">{senderName}</span> {renderNativeInlineEmojiText(renderedBody.body)}
        </p>
    );
});
