import {
    memo,
    useCallback,
    useContext,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
    type RefObject,
} from "react";
import { createPortal } from "react-dom";
import type { RenderedEmoticon } from "../../components/emoticons/emoticon-rendering";
import { TrackedRoomEmoticonImage } from "../../components/emoticons/tracked-room-emoticon-image";
import { customEmojiShortcodeFromImageElement, isCustomEmojiImageElement } from "../../rich-text/custom-emoji-html";
import {
    NATIVE_INLINE_EMOJI_CLASS,
    NATIVE_INLINE_EMOJI_LINE_CLASSNAMES,
    wrapNativeLargeEmojiInHtml,
    wrapNativeInlineEmojiInHtml,
} from "../../rich-text/emoji";
import { UserContextMenuContext } from "@/components/user-context-menu";
import { useUserInfoPopover } from "@/features/user-info-popover";
import { openExternalUrl } from "@/core/platform/external";
import { openMatrixEventLink } from "@/features/navigation";
import { cn } from "@/lib/utils";
import { buildOriginalMediaCacheUrl } from "@/shared/media-thumbnail-cache-url";
import { EMOJI_ONLY_MESSAGE_CLASS } from "./native-emoji-text";
import { useChatLinkContextMenu } from "./chat-link-context-menu";
import { cleanTrackingUrl } from "../../model/url-cleanup/clean-tracking-url";
import { resolveUrlCleanupPolicy } from "../../model/url-cleanup/use-url-cleanup-policy";
import { useRichTextCodeBlocks } from "./rich-text-code-blocks";

const CUSTOM_EMOJI_CLASS = "custom-emoji";
const INLINE_CUSTOM_EMOJI_WRAPPER_CLASSNAMES = `${CUSTOM_EMOJI_CLASS} inline-flex size-6 items-center justify-center align-[calc(0.5cap-0.75rem)]`;
const INLINE_CUSTOM_EMOJI_IMAGE_CLASSNAMES = "block size-full object-contain";
const LARGE_CUSTOM_EMOJI_WRAPPER_CLASSNAMES = `${CUSTOM_EMOJI_CLASS} inline-flex size-12 items-center justify-center align-middle`;
const LARGE_CUSTOM_EMOJI_IMAGE_CLASSNAMES = "block size-full object-contain";
const RICH_TEXT_LIST_CLASSNAMES = "[&_ul]:my-0.5 [&_ol]:my-0.5 [&_ul]:list-outside [&_ol]:list-outside [&_ul]:list-disc [&_ol]:list-decimal [&_ul]:ps-5 [&_ol]:ps-5 [&_ul_ul]:list-[circle] [&_ul_ul_ul]:list-[square] [&_li+li]:mt-0.5";
const RICH_TEXT_PRE_CLASSNAMES = "[&_pre]:whitespace-pre-wrap [&_pre]:wrap-anywhere";

interface RichTextCustomEmojiDescriptor {
    alt: string;
    emojiId: string | null;
    hasLocalVerifiedCopy: boolean;
    imageClassName: string;
    mime: string | null;
    originalSource: string;
    title: string | null;
}

const EMPTY_CUSTOM_EMOJIS: readonly RichTextCustomEmojiDescriptor[] = [];

interface RichTextContentProps {
    clientId: string;
    roomId: string;
    html: string;
    className: string;
    roomEmoticonMap: ReadonlyMap<string, RenderedEmoticon>;
    autoplayGifs?: boolean;
}

function prepareRichTextCustomEmojis(
    html: string,
    clientId: string,
    roomEmoticonMap: ReadonlyMap<string, RenderedEmoticon>,
    customEmojiClassNames: {
        wrapper: string;
        image: string;
    },
): { html: string; emojis: readonly RichTextCustomEmojiDescriptor[] } {
    if (!html.includes("<img") || typeof document === "undefined") {
        return { html, emojis: EMPTY_CUSTOM_EMOJIS };
    }

    const template = document.createElement("template");
    template.innerHTML = html;

    for (const stray of Array.from(template.content.querySelectorAll("[data-custom-emoji-host]"))) {
        stray.removeAttribute("data-custom-emoji-host");
    }

    const emojis: RichTextCustomEmojiDescriptor[] = [];

    for (const image of Array.from(template.content.querySelectorAll<HTMLImageElement>("img"))) {
        const source = image.getAttribute("src")?.trim() ?? "";
        if (!isCustomEmojiImageElement(image, {
            requireMxc: true,
        })) {
            const url = buildOriginalMediaCacheUrl({ clientId, source });
            if (url) image.setAttribute("src", url);
            else image.removeAttribute("src");
            continue;
        }

        const shortcode = customEmojiShortcodeFromImageElement(image, { allowBareShortcode: image.hasAttribute("data-mx-emoticon") });
        const roomEmoticon = shortcode ? roomEmoticonMap.get(shortcode) : undefined;
        const originalSource = roomEmoticon?.src ?? source;
        const resolvedSource = buildOriginalMediaCacheUrl({
            clientId,
            source: originalSource,
        });
        if (!resolvedSource) {
            image.replaceWith(document.createTextNode(image.alt));
            continue;
        }

        const descriptorIndex = emojis.length;
        emojis.push({
            alt: image.alt,
            emojiId: image.dataset.emojiId ?? roomEmoticon?.emojiId ?? null,
            hasLocalVerifiedCopy:
                image.dataset.hasLocalVerifiedCopy === "true"
                || Boolean(roomEmoticon?.hasLocalVerifiedCopy),
            imageClassName: customEmojiClassNames.image,
            mime: roomEmoticon?.mime ?? null,
            originalSource,
            title: image.getAttribute("title"),
        });

        const parent = image.parentElement;
        if (
            parent?.classList.contains(CUSTOM_EMOJI_CLASS)
            && !parent.dataset.customEmojiHost
            && parent.childNodes.length === 1
        ) {
            parent.className = customEmojiClassNames.wrapper;
            parent.dataset.customEmojiHost = String(descriptorIndex);
            image.remove();
            continue;
        }

        const wrapper = document.createElement("span");
        wrapper.className = customEmojiClassNames.wrapper;
        wrapper.dataset.customEmojiHost = String(descriptorIndex);
        image.replaceWith(wrapper);
    }

    return {
        html: template.innerHTML,
        emojis: emojis.length > 0 ? emojis : EMPTY_CUSTOM_EMOJIS,
    };
}

function useRichTextCustomEmojis(
    containerRef: RefObject<HTMLDivElement | null>,
    innerHtml: { __html: string },
    emojis: readonly RichTextCustomEmojiDescriptor[],
    context: { autoplayGifs: boolean; clientId: string; roomId: string },
) {
    const [hostState, setHostState] = useState<{
        innerHtml: { __html: string };
        hosts: HTMLElement[];
    }>({ innerHtml, hosts: [] });

    useLayoutEffect(() => {
        const nextHosts = emojis.length === 0
            ? []
            : Array.from(containerRef.current?.querySelectorAll<HTMLElement>("[data-custom-emoji-host]") ?? []);
        setHostState((current) => {
            if (current.innerHtml === innerHtml && current.hosts.length === 0 && nextHosts.length === 0) {
                return current;
            }
            return { innerHtml, hosts: nextHosts };
        });
    }, [containerRef, emojis.length, innerHtml]);

    if (hostState.innerHtml !== innerHtml || hostState.hosts.length === 0) {
        return null;
    }

    return hostState.hosts.map((host, index) => {
        const descriptorIndex = Number(host.dataset.customEmojiHost);
        const emoji = Number.isInteger(descriptorIndex) ? emojis[descriptorIndex] : undefined;
        if (!emoji || !host.isConnected) return null;
        return createPortal(
            <TrackedRoomEmoticonImage
                clientId={context.clientId}
                roomId={context.roomId}
                emojiId={emoji.emojiId}
                src={emoji.originalSource}
                mimeType={emoji.mime}
                autoplayGifs={context.autoplayGifs}
                hasLocalVerifiedCopy={emoji.hasLocalVerifiedCopy}
                alt={emoji.alt}
                title={emoji.title ?? undefined}
                className={emoji.imageClassName}
                data-mx-emoticon="true"
                data-original-src={emoji.originalSource}
            />,
            host,
            `${descriptorIndex}:${index}`,
        );
    });
}

export const RichTextContent = memo(function RichTextContent({
    clientId,
    roomId,
    html,
    className,
    roomEmoticonMap,
    autoplayGifs = true,
}: RichTextContentProps) {
    const openUserMenu = useContext(UserContextMenuContext);
    const { open: openPopover } = useUserInfoPopover();
    const { onContextMenu, contextMenu } = useChatLinkContextMenu(clientId);
    const containerRef = useRef<HTMLDivElement | null>(null);
    const isLargeEmoji = className.includes(EMOJI_ONLY_MESSAGE_CLASS);
    const preparedRichText = useMemo(() => {
        const prepared = prepareRichTextCustomEmojis(
            html,
            clientId,
            roomEmoticonMap,
            isLargeEmoji
                ? { wrapper: LARGE_CUSTOM_EMOJI_WRAPPER_CLASSNAMES, image: LARGE_CUSTOM_EMOJI_IMAGE_CLASSNAMES }
                : { wrapper: INLINE_CUSTOM_EMOJI_WRAPPER_CLASSNAMES, image: INLINE_CUSTOM_EMOJI_IMAGE_CLASSNAMES },
        );
        return {
            emojis: prepared.emojis,
            html: isLargeEmoji
                ? wrapNativeLargeEmojiInHtml(prepared.html)
                : wrapNativeInlineEmojiInHtml(prepared.html),
        };
    }, [clientId, html, isLargeEmoji, roomEmoticonMap]);
    const { innerHtml, codeBlocks } = useRichTextCodeBlocks(containerRef, preparedRichText.html);
    const customEmojis = useRichTextCustomEmojis(containerRef, innerHtml, preparedRichText.emojis, {
        autoplayGifs,
        clientId,
        roomId,
    });
    const hasNativeInlineEmoji = !isLargeEmoji && preparedRichText.html.includes(NATIVE_INLINE_EMOJI_CLASS);
    const hasInlineCustomEmoji = !isLargeEmoji && preparedRichText.emojis.length > 0;
    const renderedClassName = cn(
        className,
        RICH_TEXT_LIST_CLASSNAMES,
        RICH_TEXT_PRE_CLASSNAMES,
        hasNativeInlineEmoji && NATIVE_INLINE_EMOJI_LINE_CLASSNAMES,
        !hasNativeInlineEmoji && hasInlineCustomEmoji && "leading-6",
        "isolate [contain:layout_paint_style]",
    );

    const handleClick = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
        const target = e.target as HTMLElement;

        const badge = target.closest<HTMLElement>(".mention-badge");
        if (badge) {
            e.preventDefault();
            e.stopPropagation();
            const userId = badge.dataset.userId ?? "";
            if (userId && !badge.dataset.roomMention) {
                openPopover(userId, clientId, badge.getBoundingClientRect(), roomId);
            }
            return;
        }

        const anchor = target.closest<HTMLAnchorElement>("a[href]");
        if (anchor) {
            e.preventDefault();
            const href = anchor.getAttribute("href");
            if (href && openMatrixEventLink(href, clientId, anchor)) return;
            const preserveCode = Boolean(anchor.closest("pre, code"));
            if (href) void resolveUrlCleanupPolicy(clientId).then((policy) => (
                openExternalUrl(preserveCode ? href : cleanTrackingUrl(href, policy).url)
            ));
        }
    }, [openPopover, clientId, roomId]);

    return (
        <>
            {contextMenu}
            <div
                ref={containerRef}
                className={renderedClassName}
                dangerouslySetInnerHTML={innerHtml}
                onClick={handleClick}
                onAuxClick={(event) => {
                    if (event.button === 1) handleClick(event);
                }}
                onContextMenu={(event) => {
                    const badge = event.target instanceof Element
                        ? event.target.closest<HTMLElement>("button.mention-badge[data-user-id]") : null;
                    if (openUserMenu && badge?.dataset.userId) {
                        openUserMenu(event, {
                            clientId, roomId, userId: badge.dataset.userId,
                            displayName: badge.textContent || badge.dataset.userId,
                        });
                    } else {
                        onContextMenu(event);
                    }
                }}
            />
            {codeBlocks}
            {customEmojis}
        </>
    );
});
