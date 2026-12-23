import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Play } from "lucide-react";
import { Button } from "@/components/ui/button";
import * as mediaBridge from "@/core/bridge/media";
import { getElectronApi } from "@/core/platform/electron-api";
import { openExternalUrl } from "@/core/platform/external";
import type { UrlPreview } from "@/core/types";
import {
    getClientEmbedProvider,
    isAllowedClientEmbedUrl,
    type ClientEmbedProvider,
} from "../url-preview-utils";
import {
    clearTextMessageLinkPreviewCache,
    getCachedOEmbedPreview,
    getOrFetchOEmbedPreview,
    registerMountedEmbedIframe,
} from "./link-preview-cache";

export { clearTextMessageLinkPreviewCache };

const PROVIDER_COLORS: ReadonlyMap<string, string> = new Map([
    ["youtube", "#ff0000"],
    ["vimeo", "#1ab7ea"],
    ["spotify", "#1db954"],
    ["soundcloud", "#ff5500"],
    ["x", "#71717a"],
    ["tiktok", "#fe2c55"],
]);

// Accept only utilityProcess-transcoded static WebP thumbnails bounded to <= 192 KiB base64.
const SAFE_DATA_IMAGE_RE = /^data:image\/webp;base64,[A-Za-z0-9+/=]{1,262148}$/;

function fetchOEmbedPreview(clientId: string, url: string): Promise<UrlPreview | null> {
    return getOrFetchOEmbedPreview(clientId, url, mediaBridge.fetchUrlPreview);
}

function colorForProvider(siteName: string | null | undefined): string {
    const key = siteName?.trim().toLowerCase() ?? "";
    return PROVIDER_COLORS.get(key) ?? "#71717a";
}

function resolveCanonicalHttpsUrl(candidate: string | null | undefined, fallback: string): string {
    if (candidate) {
        try {
            const parsed = new URL(candidate);
            if (parsed.protocol === "https:") return parsed.toString();
        } catch {
            // Fall back to the extracted link URL if canonical URL is invalid.
        }
    }
    return fallback;
}

function extractDisplayHost(rawUrl: string): string {
    try {
        return new URL(rawUrl).hostname.replace(/^www\./, "");
    } catch {
        return rawUrl;
    }
}

function playButtonHoverClass(provider: ClientEmbedProvider): string {
    if (provider === "vimeo") return "group-hover:bg-[#1ab7ea]";
    if (provider === "spotify") return "group-hover:bg-[#1db954]";
    if (provider === "soundcloud") return "group-hover:bg-[#ff5500]";
    return "group-hover:bg-[#ff0000]";
}

function embedPlayerContainerClass(provider: ClientEmbedProvider, embedUrl: string): string {
    if (provider === "spotify") {
        if (embedUrl.includes("/embed/track/") || embedUrl.includes("/embed/episode/")) {
            return "h-[152px]";
        }
        return "h-[352px]";
    }
    return "aspect-video";
}

function PreviewArtwork({
    src,
    letterboxBlur,
}: {
    src: string;
    letterboxBlur: boolean;
}) {
    if (!letterboxBlur) {
        return (
            <img
                src={src}
                alt=""
                loading="lazy"
                decoding="async"
                fetchPriority="low"
                className="h-full w-full object-cover transition-none group-hover:scale-[1.01]"
            />
        );
    }

    return (
        <>
            <img
                src={src}
                alt=""
                aria-hidden="true"
                data-letterbox-backdrop="true"
                loading="lazy"
                decoding="async"
                fetchPriority="low"
                className="pointer-events-none absolute inset-0 h-full w-full scale-125 object-cover blur-2xl brightness-75 saturate-125"
            />
            <img
                src={src}
                alt=""
                loading="lazy"
                decoding="async"
                fetchPriority="low"
                className="relative h-full w-full object-contain transition-none group-hover:scale-[1.01]"
            />
        </>
    );
}

type LinkPreviewState =
    | { status: "ready"; preview: UrlPreview }
    | { status: "empty"; preview: null };

function getInitialLinkPreviewState(clientId: string, url: string): LinkPreviewState {
    const cached = getCachedOEmbedPreview(clientId, url);
    return cached ? { status: "ready", preview: cached } : { status: "empty", preview: null };
}

function ProviderEmbedIframe({ src, title }: { src: string; title: string }) {
    const iframeRef = useRef<HTMLIFrameElement | null>(null);
    const allowed = isAllowedClientEmbedUrl(src);

    useEffect(() => {
        const iframe = iframeRef.current;
        if (!iframe || !allowed) return;
        const releaseEmbedSession = registerMountedEmbedIframe(() => {
            void getElectronApi()?.clearEmbedSession?.({ clearPreviewCache: false })?.catch(() => {});
        });
        (iframe as HTMLIFrameElement & { credentialless?: boolean }).credentialless = true;
        iframe.setAttribute("credentialless", "");
        iframe.src = src;
        return () => {
            iframe.removeAttribute("src");
            releaseEmbedSession();
        };
    }, [allowed, src]);

    if (!allowed) return null;

    return (
        <iframe
            ref={iframeRef}
            title={title}
            className="h-full w-full border-0"
            sandbox="allow-scripts allow-same-origin"
            allow="autoplay; picture-in-picture"
            referrerPolicy="no-referrer"
        />
    );
}

interface LinkPreviewHeaderProps {
    siteName: string;
    authorName: string | null;
    title: string | null;
    description: string | null;
    host: string;
    isXTextFirst: boolean;
    onOpen: () => void;
}

function LinkPreviewHeader({
    siteName,
    authorName,
    title,
    description,
    host,
    isXTextFirst,
    onOpen,
}: LinkPreviewHeaderProps) {
    if (isXTextFirst) {
        const heading = authorName ?? siteName;
        return (
            <div className="flex flex-col gap-1.5">
                <p className="truncate text-xs font-medium tracking-[0.02em] text-muted-foreground">{siteName}</p>
                <Button
                    type="button"
                    variant="link"
                    size="inline"
                    className="max-w-full self-start justify-start whitespace-normal text-left"
                    onClick={onOpen}
                >
                    <span className="line-clamp-2 text-base font-semibold leading-snug text-primary decoration-primary/60 underline-offset-[1px] [text-decoration-skip-ink:auto] [text-decoration-thickness:from-font] transition-none hover:underline">
                        {heading}
                    </span>
                </Button>
                {description ? (
                    <p className="line-clamp-6 whitespace-pre-line text-sm leading-relaxed text-foreground/90">
                        {description}
                    </p>
                ) : null}
            </div>
        );
    }

    const heading = title ?? host;
    return (
        <div className="flex flex-col gap-1">
            <p className="truncate text-xs font-medium tracking-[0.02em] text-muted-foreground">{siteName}</p>
            {authorName ? (
                <p className="truncate text-sm font-semibold text-foreground/90">{authorName}</p>
            ) : null}
            <Button
                type="button"
                variant="link"
                size="inline"
                className="max-w-full self-start justify-start whitespace-normal text-left"
                onClick={onOpen}
            >
                <span className="line-clamp-2 text-base font-semibold leading-snug text-primary decoration-primary/60 underline-offset-[1px] [text-decoration-skip-ink:auto] [text-decoration-thickness:from-font] transition-none hover:underline">
                    {heading}
                </span>
            </Button>
            {description ? (
                <p className="line-clamp-2 text-sm leading-snug text-muted-foreground">{description}</p>
            ) : null}
        </div>
    );
}

interface LinkPreviewMediaProps {
    embedUrl: string | null;
    embedProvider: ClientEmbedProvider | null;
    useLetterboxBlur: boolean;
    isPlayerOpen: boolean;
    previewImageUrl: string | null;
    heading: string;
    playLabel: string;
    openLabel: string;
    onPlay: () => void;
    onOpen: () => void;
}

function LinkPreviewMedia({
    embedUrl,
    embedProvider,
    useLetterboxBlur,
    isPlayerOpen,
    previewImageUrl,
    heading,
    playLabel,
    openLabel,
    onPlay,
    onOpen,
}: LinkPreviewMediaProps) {
    if (!previewImageUrl && !embedUrl) return null;

    if (embedUrl && embedProvider) {
        if (isPlayerOpen) {
            const playerSizeClass = embedPlayerContainerClass(embedProvider, embedUrl);
            return (
                <div className={`relative mt-2.5 ${playerSizeClass} overflow-hidden rounded-lg bg-black`}>
                    <div className="h-full w-full bg-black">
                        <ProviderEmbedIframe key={embedUrl} src={embedUrl} title={heading} />
                    </div>
                </div>
            );
        }
        const posterBgClass = previewImageUrl && !useLetterboxBlur ? "bg-black" : "bg-muted/60";
        const hoverAccent = playButtonHoverClass(embedProvider);
        return (
            <div className={`relative mt-2.5 aspect-video overflow-hidden rounded-lg ${posterBgClass}`}>
                <Button
                    type="button"
                    variant="ghost"
                    size="inline"
                    className="relative block h-full w-full overflow-hidden rounded-none focus-visible:ring-inset"
                    aria-label={playLabel}
                    onClick={onPlay}
                >
                    {previewImageUrl ? (
                        <PreviewArtwork src={previewImageUrl} letterboxBlur={useLetterboxBlur} />
                    ) : null}
                    <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/18 via-transparent to-transparent" />
                    <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/0 transition-none group-hover:bg-black/18">
                        <div className={`flex h-12 w-12 items-center justify-center rounded-full bg-black/55 text-white opacity-85 shadow-[0_8px_24px_rgba(0,0,0,0.32)] transition-none group-hover:scale-105 ${hoverAccent} group-hover:opacity-100`}>
                            <Play className="ml-0.5 h-5 w-5 fill-current" aria-hidden="true" />
                        </div>
                    </div>
                </Button>
            </div>
        );
    }

    if (!previewImageUrl) return null;

    return (
        <div className="relative mt-2.5 aspect-video overflow-hidden rounded-lg bg-muted/60">
            <Button
                type="button"
                variant="ghost"
                size="inline"
                className="relative block h-full w-full overflow-hidden rounded-none focus-visible:ring-inset"
                aria-label={openLabel}
                onClick={onOpen}
            >
                <PreviewArtwork src={previewImageUrl} letterboxBlur={useLetterboxBlur} />
                <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/18 via-transparent to-transparent" />
            </Button>
        </div>
    );
}

export function LinkPreview({ clientId, url }: { clientId: string; url: string }) {
    const [previewState, setPreviewState] = useState<LinkPreviewState>(() => getInitialLinkPreviewState(clientId, url));
    const { t } = useTranslation();
    const [isPlayerOpen, setIsPlayerOpen] = useState(false);

    useEffect(() => {
        let cancelled = false;
        setIsPlayerOpen(false);
        setPreviewState(getInitialLinkPreviewState(clientId, url));
        void fetchOEmbedPreview(clientId, url)
            .then((next) => {
                if (!cancelled) {
                    setPreviewState(next
                        ? { status: "ready", preview: next }
                        : { status: "empty", preview: null });
                }
            })
            .catch(() => {
                if (!cancelled) setPreviewState({ status: "empty", preview: null });
            });
        return () => {
            cancelled = true;
        };
    }, [clientId, url]);

    const preview = previewState.preview;
    const canonicalUrl = useMemo(
        () => resolveCanonicalHttpsUrl(preview?.url, url),
        [preview?.url, url],
    );
    const host = useMemo(() => extractDisplayHost(canonicalUrl), [canonicalUrl]);
    const stripeColor = useMemo(
        () => colorForProvider(preview?.site_name),
        [preview?.site_name],
    );
    const embedUrl = useMemo(() => {
        if (!preview?.embed_url) return null;
        return isAllowedClientEmbedUrl(preview.embed_url) ? preview.embed_url : null;
    }, [preview?.embed_url]);
    const embedProvider = useMemo(
        () => (embedUrl ? getClientEmbedProvider(embedUrl) : null),
        [embedUrl],
    );

    if (!preview) return null;

    const providerKey = preview.site_name?.trim().toLowerCase() ?? "";
    const siteName = preview.site_name ?? host;
    const authorName = preview.author_name ?? null;
    const description = preview.description ?? null;
    const isXTextFirst = providerKey === "x" && preview.title === null && description !== null;
    const useLetterboxBlur = providerKey !== "youtube";
    const heading = isXTextFirst ? (authorName ?? siteName) : (preview.title ?? host);
    const previewImageUrl = preview.image_url && SAFE_DATA_IMAGE_RE.test(preview.image_url)
        ? preview.image_url
        : null;
    const hasMediaFrame = Boolean(previewImageUrl || (embedUrl && embedProvider));
    const cardMaxWidthClass = hasMediaFrame ? "max-w-md" : "max-w-xl";

    const handleOpen = () => {
        openExternalUrl(canonicalUrl);
    };

    return (
        <div
            className={`group mt-2 flex w-full ${cardMaxWidthClass} items-stretch overflow-hidden rounded-xl border border-border bg-secondary text-left text-secondary-foreground shadow-[0_8px_22px_rgba(0,0,0,0.14)] ring-1 ring-foreground/5 transition-none hover:border-border/90 hover:bg-secondary/90`}
            data-timeline-url-preview="ready"
        >
            <span aria-hidden className="w-1.5 shrink-0" style={{ backgroundColor: stripeColor }} />
            <div className="flex min-w-0 flex-1 flex-col px-3 py-2">
                <LinkPreviewHeader
                    siteName={siteName}
                    authorName={authorName}
                    title={preview.title}
                    description={description}
                    host={host}
                    isXTextFirst={isXTextFirst}
                    onOpen={handleOpen}
                />
                <LinkPreviewMedia
                    embedUrl={embedUrl}
                    embedProvider={embedProvider}
                    useLetterboxBlur={useLetterboxBlur}
                    isPlayerOpen={isPlayerOpen}
                    previewImageUrl={previewImageUrl}
                    heading={heading}
                    playLabel={t("timeline.linkPreview.play", { defaultValue: "Play {{title}}", title: heading })}
                    openLabel={t("timeline.linkPreview.open", { defaultValue: "Open {{title}}", title: heading })}
                    onPlay={() => {
                        setIsPlayerOpen(true);
                    }}
                    onOpen={handleOpen}
                />
            </div>
        </div>
    );
}
