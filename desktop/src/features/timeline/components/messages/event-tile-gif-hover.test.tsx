// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TimelineEventData } from "@/core/types";
import { avatarCache, avatarCacheUrl } from "@/shared/avatar-cache";
import type { RenderedEmoticon } from "../emoticons/emoticon-rendering";
import {
    cleanupEventTileFixture,
    createEventTileFixture,
    renderEventTile,
    sharedProps,
    textEvent,
    type EventTileFixture,
} from "./event-tile-test-harness";
import {
    cleanupMediaRendererElectronApi,
    expectAccountMediaUrl,
    flushPromises,
    installMediaRendererElectronApi,
    resetMediaRendererMocks,
} from "../../renderers/media-message-test-harness";

function expectStaticCacheThumbnailUrl(actual: string | null | undefined, source: string) {
    const parsed = new URL(actual ?? "");
    expect(parsed.protocol).toBe("tungstn-media-cache:");
    expect(parsed.hostname).toBe("thumbnail");
    expect(parsed.searchParams.get("clientId")).toBe("client-1");
    expect(parsed.searchParams.get("source")).toBe(source);
    expect(parsed.searchParams.get("animated")).toBe("false");
}

function expectOriginalPlaybackUrl(actual: string | null | undefined, source: string) {
    const parsed = new URL(actual ?? "");
    expect(parsed.protocol).toBe("tungstn-media-playback:");
    expect(parsed.hostname).toBe("media");
    expect(parsed.searchParams.get("clientId")).toBe("client-1");
    expect(parsed.searchParams.get("source")).toBe(source);
}

function gifImageEvent(overrides: Partial<TimelineEventData> = {}): TimelineEventData {
    return {
        ...textEvent({ id: "$gif-event" }),
        sender_avatar_url: "mxc://example/animated-avatar",
        content: {
            type: "Image",
            body: "reaction.gif",
            filename: "reaction.gif",
            caption: null,
            formatted_caption: null,
            url: "mxc://example/full-gif",
            source_json: null,
            thumbnail_url: "mxc://example/static-poster",
            mime_type: "image/gif",
            thumbnail_mime_type: "image/jpeg",
            is_animated: true,
            blurhash: null,
            width: 320,
            height: 240,
            size: 1024,
        },
        ...overrides,
    };
}

function getImageElements(container: HTMLElement) {
    const gutter = container.querySelector<HTMLElement>("[data-image-gutter='true']");
    const frame = gutter?.parentElement ?? null;
    const button = frame?.querySelector<HTMLButtonElement>("button[aria-label='View image']") ?? null;
    const img = button?.querySelector<HTMLImageElement>("img") ?? null;
    const gifBadge = container.querySelector<HTMLElement>("[data-timeline-gif-badge='true']");
    const pausedGifBadge = container.querySelector<HTMLElement>("[data-timeline-paused-gif-badge='true']");
    return { button, frame, gifBadge, gutter, img, pausedGifBadge };
}

describe("EventTile GIF hover playback", () => {
    let fixture: EventTileFixture;

    beforeEach(() => {
        (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
        resetMediaRendererMocks();
        installMediaRendererElectronApi();
        fixture = createEventTileFixture();
    });

    afterEach(async () => {
        await act(async () => {
            window.dispatchEvent(new Event("focus"));
        });
        await cleanupEventTileFixture(fixture);
        cleanupMediaRendererElectronApi();
        vi.restoreAllMocks();
    });

    it("animates GIFs on timeline-item hover without activating image overlays or avatar motion", async () => {
        const avatarThumb = avatarCacheUrl("mxc://example/animated-avatar", {
            clientId: "client-1",
            size: "lg",
            thumbnail: true,
        });
        avatarCache.markOk(avatarThumb);

        const event = gifImageEvent();
        const props = sharedProps({ autoplayGifs: false, previewMedia: true });

        await act(async () => {
            renderEventTile(fixture.root, { event, sharedProps: props });
        });
        await flushPromises();

        await vi.waitFor(() => {
            const { img } = getImageElements(fixture.container);
            expectAccountMediaUrl(img?.getAttribute("src"), "mxc://example/static-poster");
        });

        const tile = fixture.container.querySelector<HTMLLIElement>("li.mx_EventTile")!;
        const initial = getImageElements(fixture.container);
        expect(initial.gutter?.className).toContain("opacity-0");
        expect(initial.gutter?.className).toContain("pointer-events-none");
        expect(initial.frame?.className).toContain("after:opacity-0");
        expect(initial.frame?.className).not.toContain("after:opacity-100");
        expect(initial.gifBadge).toBeNull();
        expect(initial.pausedGifBadge?.textContent).toBe("GIF");
        expect(initial.pausedGifBadge?.dataset.state).toBe("visible");
        expect(initial.pausedGifBadge?.className).toContain("opacity-100");
        expect(initial.pausedGifBadge?.className).toContain("pointer-events-none");
        expect(tile.querySelector('[data-slot="avatar-motion-image"]')).toBeNull();

        await act(async () => {
            tile.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
        });

        const onRowHover = getImageElements(fixture.container);
        expectAccountMediaUrl(onRowHover.img?.getAttribute("src"), "mxc://example/full-gif");
        expect(onRowHover.gutter?.className).toContain("opacity-0");
        expect(onRowHover.gutter?.className).toContain("pointer-events-none");
        expect(onRowHover.gutter?.className).not.toContain("opacity-100");
        expect(onRowHover.frame?.className).toContain("after:opacity-0");
        expect(onRowHover.frame?.className).not.toContain("after:opacity-100");
        expect(onRowHover.gifBadge).toBeNull();
        expect(onRowHover.pausedGifBadge?.dataset.state).toBe("hidden");
        expect(onRowHover.pausedGifBadge?.className).toContain("opacity-0");
        expect(tile.querySelector('[data-slot="avatar-motion-image"]')).toBeNull();

        await act(async () => {
            onRowHover.button?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
        });

        const onDirectImageHover = getImageElements(fixture.container);
        expectAccountMediaUrl(onDirectImageHover.img?.getAttribute("src"), "mxc://example/full-gif");
        expect(onDirectImageHover.gutter?.className).toContain("opacity-100");
        expect(onDirectImageHover.frame?.className).toContain("after:opacity-100");
        expect(onDirectImageHover.gifBadge).not.toBeNull();
        expect(onDirectImageHover.pausedGifBadge?.dataset.state).toBe("hidden");
        expect(onDirectImageHover.pausedGifBadge?.className).toContain("opacity-0");

        await act(async () => {
            onDirectImageHover.button?.dispatchEvent(
                new MouseEvent("mouseout", { bubbles: true, relatedTarget: tile }),
            );
        });

        const backOnRow = getImageElements(fixture.container);
        expectAccountMediaUrl(backOnRow.img?.getAttribute("src"), "mxc://example/full-gif");
        expect(backOnRow.gutter?.className).toContain("opacity-0");
        expect(backOnRow.frame?.className).toContain("after:opacity-0");
        expect(backOnRow.gifBadge).toBeNull();
        expect(backOnRow.pausedGifBadge?.dataset.state).toBe("hidden");

        await act(async () => {
            tile.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
        });

        const afterLeave = getImageElements(fixture.container);
        expectAccountMediaUrl(afterLeave.img?.getAttribute("src"), "mxc://example/static-poster");
        expect(afterLeave.pausedGifBadge?.dataset.state).toBe("visible");
        expect(afterLeave.pausedGifBadge?.className).toContain("opacity-100");
    });

    it("does not animate GIFs on non-hover row pinning (focus or open picker) and clears hover when leaving into external portals", async () => {
        const event = gifImageEvent();
        const props = sharedProps({ autoplayGifs: false, previewMedia: true });

        await act(async () => {
            renderEventTile(fixture.root, { event, isPickerOpen: true, sharedProps: props });
        });
        await flushPromises();

        await vi.waitFor(() => {
            const { img } = getImageElements(fixture.container);
            expectAccountMediaUrl(img?.getAttribute("src"), "mxc://example/static-poster");
        });

        const tile = fixture.container.querySelector<HTMLLIElement>("li.mx_EventTile")!;
        const reactionButton = tile.querySelector<HTMLButtonElement>('button[title="React with 👍"]');
        expect(reactionButton).not.toBeNull();

        await act(async () => {
            reactionButton?.focus();
        });
        expectAccountMediaUrl(getImageElements(fixture.container).img?.getAttribute("src"), "mxc://example/static-poster");

        await act(async () => {
            tile.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
        });
        expectAccountMediaUrl(getImageElements(fixture.container).img?.getAttribute("src"), "mxc://example/full-gif");

        const externalPortalNode = document.createElement("div");
        document.body.appendChild(externalPortalNode);
        try {
            await act(async () => {
                tile.dispatchEvent(
                    new MouseEvent("mouseout", { bubbles: true, relatedTarget: externalPortalNode }),
                );
            });
            expectAccountMediaUrl(
                getImageElements(fixture.container).img?.getAttribute("src"),
                "mxc://example/static-poster",
            );
        } finally {
            externalPortalNode.remove();
        }
    });

    it("keeps static non-animated images unchanged when hovering the timeline item", async () => {
        const event = gifImageEvent({
            content: {
                type: "Image",
                body: "photo.png",
                filename: "photo.png",
                caption: null,
                formatted_caption: null,
                url: "mxc://example/full-png",
                source_json: null,
                thumbnail_url: "mxc://example/thumb-png",
                mime_type: "image/png",
                thumbnail_mime_type: "image/png",
                is_animated: false,
                blurhash: null,
                width: 320,
                height: 240,
                size: 1024,
            },
        });
        const props = sharedProps({ autoplayGifs: false, previewMedia: true });

        await act(async () => {
            renderEventTile(fixture.root, { event, sharedProps: props });
        });
        await flushPromises();

        await vi.waitFor(() => {
            const { img } = getImageElements(fixture.container);
            expectAccountMediaUrl(img?.getAttribute("src"), "mxc://example/thumb-png");
        });

        const tile = fixture.container.querySelector<HTMLLIElement>("li.mx_EventTile")!;
        await act(async () => {
            tile.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
        });

        const onRowHover = getImageElements(fixture.container);
        expectAccountMediaUrl(onRowHover.img?.getAttribute("src"), "mxc://example/thumb-png");
        expect(onRowHover.gutter?.className).toContain("opacity-0");
        expect(onRowHover.frame?.className).toContain("after:opacity-0");
        expect(onRowHover.gifBadge).toBeNull();
        expect(onRowHover.pausedGifBadge).toBeNull();
    });

    it("resumes row hover playback when moving back from a portaled dialog onto the timeline item", async () => {
        const event = gifImageEvent();
        const props = sharedProps({ autoplayGifs: false, previewMedia: true });

        await act(async () => {
            renderEventTile(fixture.root, { event, sharedProps: props });
        });
        await flushPromises();

        await vi.waitFor(() => {
            expectAccountMediaUrl(getImageElements(fixture.container).img?.getAttribute("src"), "mxc://example/static-poster");
        });

        const tile = fixture.container.querySelector<HTMLLIElement>("li.mx_EventTile")!;
        const { button } = getImageElements(fixture.container);
        const senderButton = tile.querySelector<HTMLButtonElement>(".mx_EventTile_senderDetails button")!;

        await act(async () => {
            tile.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
            button?.click();
        });

        const dialogContent = document.body.querySelector<HTMLElement>("[role='dialog']");
        expect(dialogContent).not.toBeNull();

        await act(async () => {
            button?.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: dialogContent }));
            dialogContent?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, relatedTarget: button }));
        });
        expectAccountMediaUrl(getImageElements(fixture.container).img?.getAttribute("src"), "mxc://example/static-poster");

        await act(async () => {
            dialogContent?.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: senderButton }));
            senderButton.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, relatedTarget: dialogContent }));
        });

        const returned = getImageElements(fixture.container);
        expectAccountMediaUrl(returned.img?.getAttribute("src"), "mxc://example/full-gif");
        expect(returned.gutter?.className).toContain("opacity-0");
        expect(returned.frame?.className).toContain("after:opacity-0");
    });

    it("clears GIF playback and image overlays after opening and dismissing the image context menu", async () => {
        const event = gifImageEvent();
        const props = sharedProps({ autoplayGifs: false, previewMedia: true });

        await act(async () => {
            renderEventTile(fixture.root, { event, sharedProps: props });
        });
        await flushPromises();

        await vi.waitFor(() => {
            expectAccountMediaUrl(getImageElements(fixture.container).img?.getAttribute("src"), "mxc://example/static-poster");
        });

        const tile = fixture.container.querySelector<HTMLLIElement>("li.mx_EventTile")!;
        const { button } = getImageElements(fixture.container);

        await act(async () => {
            tile.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
            button?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
            button?.dispatchEvent(
                new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 120, clientY: 160 }),
            );
        });

        const menuCopyItem = document.body.querySelector<HTMLElement>("[data-image-context-copy-action='true']");
        expect(menuCopyItem).not.toBeNull();

        await act(async () => {
            button?.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: menuCopyItem }));
            menuCopyItem?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, relatedTarget: button }));
            menuCopyItem?.click();
        });

        const afterDismiss = getImageElements(fixture.container);
        expect(document.activeElement).not.toBe(button);
        expectAccountMediaUrl(afterDismiss.img?.getAttribute("src"), "mxc://example/static-poster");
        expect(afterDismiss.gutter?.className).toContain("opacity-0");
        expect(afterDismiss.frame?.className).toContain("after:opacity-0");
        expect(afterDismiss.gifBadge).toBeNull();
        expect(afterDismiss.pausedGifBadge?.dataset.state).toBe("visible");
    });

    it("shows WEBP paused pill when paused, hides it when autoplayGifs is true or directly hovered even if window is inactive", async () => {
        const event = gifImageEvent({
            content: {
                type: "Image",
                body: "animated.webp",
                filename: "animated.webp",
                caption: null,
                formatted_caption: null,
                url: "mxc://example/full-webp",
                source_json: null,
                thumbnail_url: "mxc://example/static-poster",
                mime_type: "image/webp",
                thumbnail_mime_type: "image/jpeg",
                is_animated: true,
                blurhash: null,
                width: 320,
                height: 240,
                size: 1024,
            },
        });

        await act(async () => {
            window.dispatchEvent(new Event("focus"));
            renderEventTile(fixture.root, {
                event,
                sharedProps: sharedProps({ autoplayGifs: false, previewMedia: true }),
            });
        });
        await flushPromises();

        await vi.waitFor(() => {
            expectAccountMediaUrl(getImageElements(fixture.container).img?.getAttribute("src"), "mxc://example/static-poster");
        });

        const initial = getImageElements(fixture.container);
        expect(initial.pausedGifBadge?.textContent).toBe("WEBP");
        expect(initial.pausedGifBadge?.dataset.state).toBe("visible");
        expect(initial.pausedGifBadge?.className).toContain("opacity-100");

        await act(async () => {
            renderEventTile(fixture.root, {
                event,
                sharedProps: sharedProps({ autoplayGifs: true, previewMedia: true }),
            });
        });
        await flushPromises();

        const autoplaying = getImageElements(fixture.container);
        expectAccountMediaUrl(autoplaying.img?.getAttribute("src"), "mxc://example/full-webp");
        expect(autoplaying.pausedGifBadge?.dataset.state).toBe("hidden");
        expect(autoplaying.pausedGifBadge?.className).toContain("opacity-0");

        await act(async () => {
            window.dispatchEvent(new Event("blur"));
            await Promise.resolve();
        });
        const blurred = getImageElements(fixture.container);
        expectAccountMediaUrl(blurred.img?.getAttribute("src"), "mxc://example/static-poster");
        expect(blurred.pausedGifBadge?.dataset.state).toBe("visible");

        await act(async () => {
            blurred.button?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
        });
        const blurredHovered = getImageElements(fixture.container);
        expect(blurredHovered.gutter?.className).toContain("opacity-100");
        expect(blurredHovered.pausedGifBadge?.dataset.state).toBe("hidden");
        expect(blurredHovered.pausedGifBadge?.className).toContain("opacity-0");
    });

    it("pauses stickers when autoplayGifs is false and animates on row hover, direct hover, or autoplay without moving avatars", async () => {
        const avatarThumb = avatarCacheUrl("mxc://example/animated-avatar", {
            clientId: "client-1",
            size: "lg",
            thumbnail: true,
        });
        avatarCache.markOk(avatarThumb);

        const stickerUrl = "mxc://example/wave-sticker";
        const event: TimelineEventData = {
            ...textEvent({ id: "$sticker-event" }),
            sender_avatar_url: "mxc://example/animated-avatar",
            content: {
                type: "Sticker",
                body: "wave",
                url: stickerUrl,
            },
        };

        await act(async () => {
            renderEventTile(fixture.root, {
                event,
                sharedProps: sharedProps({ autoplayGifs: false, previewMedia: true }),
            });
        });

        const tile = fixture.container.querySelector<HTMLLIElement>("li.mx_EventTile")!;
        const sticker = tile.querySelector<HTMLElement>("[data-timeline-sticker='true']")!;
        const stickerImg = () => sticker.querySelector<HTMLImageElement>("img");

        expectStaticCacheThumbnailUrl(stickerImg()?.getAttribute("src"), stickerUrl);
        expect(tile.querySelector('[data-slot="avatar-motion-image"]')).toBeNull();

        await act(async () => {
            tile.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
        });
        expectOriginalPlaybackUrl(stickerImg()?.getAttribute("src"), stickerUrl);
        expect(tile.querySelector('[data-slot="avatar-motion-image"]')).toBeNull();

        await act(async () => {
            tile.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
        });
        expectStaticCacheThumbnailUrl(stickerImg()?.getAttribute("src"), stickerUrl);

        await act(async () => {
            sticker.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
        });
        expectOriginalPlaybackUrl(stickerImg()?.getAttribute("src"), stickerUrl);

        await act(async () => {
            sticker.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
        });
        expectStaticCacheThumbnailUrl(stickerImg()?.getAttribute("src"), stickerUrl);

        await act(async () => {
            renderEventTile(fixture.root, {
                event,
                sharedProps: sharedProps({ autoplayGifs: true, previewMedia: true }),
            });
        });
        expectOriginalPlaybackUrl(stickerImg()?.getAttribute("src"), stickerUrl);

        await act(async () => {
            window.dispatchEvent(new Event("blur"));
            await Promise.resolve();
        });
        expectStaticCacheThumbnailUrl(stickerImg()?.getAttribute("src"), stickerUrl);
    });

    it("observes autoplayGifs and timeline-item hover for inline custom emoji and reaction custom emoji without animating avatars", async () => {
        const avatarThumb = avatarCacheUrl("mxc://example/animated-avatar", {
            clientId: "client-1",
            size: "lg",
            thumbnail: true,
        });
        avatarCache.markOk(avatarThumb);

        const roomEmoticonMap: ReadonlyMap<string, RenderedEmoticon> = new Map([
            ["party", {
                shortcode: "party",
                src: "mxc://example/party-emoji",
                emojiId: "te_party",
                sha256: null,
                hasLocalVerifiedCopy: false,
                mime: "image/gif",
            }],
            ["wave", {
                shortcode: "wave",
                src: "mxc://example/wave-emoji",
                emojiId: "te_wave",
                sha256: null,
                hasLocalVerifiedCopy: false,
                mime: null,
            }],
            ["staticpng", {
                shortcode: "staticpng",
                src: "mxc://example/static-png",
                emojiId: "te_static",
                sha256: null,
                hasLocalVerifiedCopy: false,
                mime: "image/png",
            }],
        ]);

        const event: TimelineEventData = {
            ...textEvent({
                id: "$emoji-and-reactions",
                body: "hello :party: :staticpng:",
                reactions: [
                    { key: ":wave:", count: 2, senders: ["@alice:example.com", "@bob:example.com"], includes_self: false },
                    { key: ":staticpng:", count: 1, senders: ["@alice:example.com"], includes_self: false },
                ],
            }),
            sender_avatar_url: "mxc://example/animated-avatar",
        };

        await act(async () => {
            renderEventTile(fixture.root, {
                event,
                sharedProps: sharedProps({
                    autoplayGifs: false,
                    previewMedia: true,
                    roomEmoticonMap,
                }),
            });
        });

        const tile = fixture.container.querySelector<HTMLLIElement>("li.mx_EventTile")!;
        const inlineParty = tile.querySelector<HTMLImageElement>(
            'img[data-mx-emoticon="true"][data-original-src="mxc://example/party-emoji"]',
        )!;
        const inlineStatic = tile.querySelector<HTMLImageElement>(
            'img[data-mx-emoticon="true"][data-original-src="mxc://example/static-png"]',
        )!;
        const reactionWaveButton = tile.querySelector<HTMLButtonElement>('button[aria-label=":wave:, 2 reactions"]')!;
        const reactionWaveImg = reactionWaveButton.querySelector<HTMLImageElement>("img")!;
        const reactionStaticImg = tile.querySelector<HTMLImageElement>(
            'button[aria-label=":staticpng:, 1 reaction"] img',
        )!;

        expectStaticCacheThumbnailUrl(inlineParty.getAttribute("src"), "mxc://example/party-emoji");
        expectOriginalPlaybackUrl(inlineStatic.getAttribute("src"), "mxc://example/static-png");
        expectStaticCacheThumbnailUrl(reactionWaveImg.getAttribute("src"), "mxc://example/wave-emoji");
        expectOriginalPlaybackUrl(reactionStaticImg.getAttribute("src"), "mxc://example/static-png");
        expect(tile.querySelector('[data-slot="avatar-motion-image"]')).toBeNull();

        // Hovering the timeline item animates both inline custom emoji and reaction custom emoji.
        await act(async () => {
            tile.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
        });
        expectOriginalPlaybackUrl(inlineParty.getAttribute("src"), "mxc://example/party-emoji");
        expectOriginalPlaybackUrl(reactionWaveImg.getAttribute("src"), "mxc://example/wave-emoji");
        expect(tile.querySelector('[data-slot="avatar-motion-image"]')).toBeNull();

        // Leaving the timeline item pauses both again.
        await act(async () => {
            tile.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
        });
        expectStaticCacheThumbnailUrl(inlineParty.getAttribute("src"), "mxc://example/party-emoji");
        expectStaticCacheThumbnailUrl(reactionWaveImg.getAttribute("src"), "mxc://example/wave-emoji");

        // Focusing the reaction pill directly animates that reaction pill while inline emoji remains paused.
        await act(async () => {
            reactionWaveButton.focus();
        });
        expectOriginalPlaybackUrl(reactionWaveImg.getAttribute("src"), "mxc://example/wave-emoji");
        expectStaticCacheThumbnailUrl(inlineParty.getAttribute("src"), "mxc://example/party-emoji");

        await act(async () => {
            reactionWaveButton.blur();
        });
        expectStaticCacheThumbnailUrl(reactionWaveImg.getAttribute("src"), "mxc://example/wave-emoji");

        // Toggling autoplayGifs propagates cleanly through EventTile memoization.
        await act(async () => {
            renderEventTile(fixture.root, {
                event,
                sharedProps: sharedProps({
                    autoplayGifs: true,
                    previewMedia: true,
                    roomEmoticonMap,
                }),
            });
        });
        expectOriginalPlaybackUrl(inlineParty.getAttribute("src"), "mxc://example/party-emoji");
        expectOriginalPlaybackUrl(reactionWaveImg.getAttribute("src"), "mxc://example/wave-emoji");

        await act(async () => {
            window.dispatchEvent(new Event("blur"));
            await Promise.resolve();
        });
        expectStaticCacheThumbnailUrl(inlineParty.getAttribute("src"), "mxc://example/party-emoji");
        expectStaticCacheThumbnailUrl(reactionWaveImg.getAttribute("src"), "mxc://example/wave-emoji");
        expectOriginalPlaybackUrl(inlineStatic.getAttribute("src"), "mxc://example/static-png");
        expectOriginalPlaybackUrl(reactionStaticImg.getAttribute("src"), "mxc://example/static-png");
    });

    it("threads autoplayGifs and timeline-item hover to custom emoji in media captions", async () => {
        const roomEmoticonMap: ReadonlyMap<string, RenderedEmoticon> = new Map([
            ["party", {
                shortcode: "party",
                src: "mxc://example/caption-party",
                emojiId: null,
                sha256: null,
                hasLocalVerifiedCopy: false,
                mime: "image/webp",
            }],
        ]);
        const event = gifImageEvent({
            content: {
                type: "Image",
                body: "caption :party:",
                filename: "photo.png",
                caption: "caption :party:",
                formatted_caption: null,
                url: "mxc://example/photo",
                source_json: null,
                thumbnail_url: "mxc://example/photo-thumb",
                mime_type: "image/png",
                thumbnail_mime_type: "image/png",
                is_animated: false,
                blurhash: null,
                width: 320,
                height: 240,
                size: 1024,
            },
        });

        await act(async () => {
            renderEventTile(fixture.root, {
                event,
                sharedProps: sharedProps({
                    autoplayGifs: false,
                    previewMedia: true,
                    roomEmoticonMap,
                }),
            });
        });

        const tile = fixture.container.querySelector<HTMLLIElement>("li.mx_EventTile")!;
        const captionEmoji = tile.querySelector<HTMLImageElement>(
            'img[data-mx-emoticon="true"][data-original-src="mxc://example/caption-party"]',
        )!;
        expectStaticCacheThumbnailUrl(captionEmoji.getAttribute("src"), "mxc://example/caption-party");

        await act(async () => {
            tile.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
        });
        expectOriginalPlaybackUrl(captionEmoji.getAttribute("src"), "mxc://example/caption-party");

        await act(async () => {
            tile.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
        });
        expectStaticCacheThumbnailUrl(captionEmoji.getAttribute("src"), "mxc://example/caption-party");

        await act(async () => {
            renderEventTile(fixture.root, {
                event,
                sharedProps: sharedProps({
                    autoplayGifs: true,
                    previewMedia: true,
                    roomEmoticonMap,
                }),
            });
        });
        expectOriginalPlaybackUrl(captionEmoji.getAttribute("src"), "mxc://example/caption-party");
    });
});
