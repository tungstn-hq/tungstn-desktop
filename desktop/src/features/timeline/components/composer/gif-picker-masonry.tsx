import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { classifyPickerPreview, extractRemoteHostname } from "./gif-picker-origin-policy";
import { filenameFromUrl } from "./gif-picker-search";
import type { GifMasonryContext } from "./hooks/use-gif-picker-controller";
import type { GifSearchResult } from "./gif-picker";
import { useProxiedGifPreview } from "./use-proxied-gif-preview";
import { SimpleTooltip } from "@/components/ui/tooltip";

export const FULL_PICKER_LOADING_SKELETONS = [
    { kind: "loading" as const, id: "loading-1", width: 320, height: 180 },
    { kind: "loading" as const, id: "loading-2", width: 320, height: 260 },
    { kind: "loading" as const, id: "loading-3", width: 320, height: 220 },
    { kind: "loading" as const, id: "loading-4", width: 320, height: 190 },
    { kind: "loading" as const, id: "loading-5", width: 320, height: 240 },
    { kind: "loading" as const, id: "loading-6", width: 320, height: 210 },
];

interface GifLoadingSkeleton {
    kind: "loading";
    id: string;
    width: number;
    height: number;
}

export type GifMasonryItemData = GifSearchResult | GifLoadingSkeleton;

function isGifLoadingSkeleton(data?: GifMasonryItemData): data is GifLoadingSkeleton {
    return Boolean(data && "kind" in data && data.kind === "loading");
}

function mediaTypeLabel(mimeType: string): string {
    if (mimeType === "image/webp") return "WEBP";
    return "GIF";
}

function GifMasonrySkeletonItem({ width, height }: { width: number; height: number }) {
    return (
        <div className="px-1 pb-2">
            <div
                data-gif-loading-skeleton="true"
                className="w-full animate-pulse rounded-md bg-muted"
                style={{ aspectRatio: `${width} / ${height}` }}
            />
        </div>
    );
}

export function GifMasonryItem({
    context,
    data,
}: {
    context: GifMasonryContext;
    data?: GifMasonryItemData;
}) {
    const { t } = useTranslation();
    const loading = isGifLoadingSkeleton(data);
    const previewKey = !loading && data ? data.previewUrl : null;
    const classification = previewKey
        ? classifyPickerPreview(previewKey, context.originPolicy)
        : null;
    const shouldRequestPreview = Boolean(
        previewKey && classification && classification.kind !== "untrusted",
    );
    const proxiedSrc = useProxiedGifPreview(
        shouldRequestPreview ? previewKey : null,
        context.onPreviewError,
    );

    if (loading) {
        return <GifMasonrySkeletonItem width={data.width} height={data.height} />;
    }

    if (!data || !previewKey || !classification) {
        return null;
    }

    if (classification.kind === "untrusted") {
        const displayTitle = data.title?.trim() || null;
        return (
            <div className="px-1 pb-2">
                <div
                    data-gif-untrusted-origin={classification.origin}
                    className="flex min-h-[6.5rem] w-full flex-col items-center justify-center gap-1.5 rounded-md border border-border/70 bg-muted/45 p-2.5 text-center"
                    style={{ aspectRatio: `${data.width} / ${data.height}` }}
                >
                    {displayTitle && (
                        <div className="w-full truncate text-xs font-medium text-foreground">
                            {displayTitle}
                        </div>
                    )}
                    <SimpleTooltip content={classification.origin}>
                        <span className="w-full truncate font-mono text-xs text-muted-foreground">
                            {classification.host}
                        </span>
                    </SimpleTooltip>
                    <div className="flex flex-wrap items-center justify-center gap-1">
                        <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => context.onApprovePreviewOnce(previewKey)}
                            className="h-7 px-2 text-xs"
                        >
                            {t("timeline.gifPicker.untrustedOrigins.loadPreview", {
                                defaultValue: "Load preview",
                            })}
                        </Button>
                        {context.canTrustOrigins && (
                            <SimpleTooltip
                                content={t("timeline.gifPicker.untrustedOrigins.allowHostTooltip", {
                                    defaultValue: "Always load external images from {{origin}}",
                                    origin: classification.origin,
                                })}
                            >
                                <Button
                                    type="button"
                                    variant="ghost"
                                    size="sm"
                                    onClick={() => context.onTrustOrigin(classification.origin)}
                                    aria-label={t("timeline.gifPicker.untrustedOrigins.allowHostAria", {
                                        defaultValue: "Always load images from {{origin}}",
                                        origin: classification.origin,
                                    })}
                                    className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
                                >
                                    {t("timeline.gifPicker.untrustedOrigins.allowHost", {
                                        defaultValue: "Allow host",
                                    })}
                                </Button>
                            </SimpleTooltip>
                        )}
                    </div>
                </div>
            </div>
        );
    }

    const isPreviewLoaded = Object.hasOwn(context.loadedPreviews, previewKey);
    const previewOpacityClass = isPreviewLoaded ? "opacity-100" : "opacity-0";
    const destinationHost = extractRemoteHostname(data.fullResUrl);
    const sendTooltip = destinationHost
        ? t("timeline.gifPicker.actions.sendGifUrlFromHost", {
            defaultValue: "Send GIF URL · {{host}}",
            host: destinationHost,
        })
        : t("timeline.gifPicker.actions.sendGifUrl", { defaultValue: "Send GIF URL" });

    return (
        <div className="px-1 pb-2">
            <SimpleTooltip content={sendTooltip}>
                <Button
                    type="button"
                    variant="ghost"
                    disabled={context.isSending}
                    onClick={() => {
                        void context.onSelect(data);
                    }}
                    className="group relative block h-auto w-full overflow-hidden rounded-md border-0 bg-muted/55 p-0 text-left leading-none transition-none hover:scale-[1.01] disabled:cursor-wait disabled:opacity-60"
                    aria-label={t("timeline.gifPicker.actions.sendGifUrl", { defaultValue: "Send GIF URL" })}
                >
                    <div
                        className="relative w-full overflow-hidden bg-muted"
                        style={{ aspectRatio: `${data.width} / ${data.height}` }}
                    >
                        {!isPreviewLoaded && (
                            <div className="absolute inset-0 animate-pulse bg-muted" />
                        )}
                        {proxiedSrc && (
                            <img
                                src={proxiedSrc}
                                data-gif-preview-url={data.previewUrl}
                                alt=""
                                loading="lazy"
                                width={data.width}
                                height={data.height}
                                onLoad={() => {
                                    context.onPreviewLoad(previewKey);
                                }}
                                onError={() => {
                                    context.onPreviewError(previewKey);
                                }}
                                className={`absolute inset-0 block h-full w-full bg-muted object-cover ${previewOpacityClass}`}
                            />
                        )}
                    </div>
                    <div className="pointer-events-none absolute left-2 top-2 rounded-full bg-black/75 px-2 py-0.5 text-xs font-medium tracking-wide text-white opacity-0 transition-none group-hover:opacity-100">
                        {mediaTypeLabel(data.mimeType)}
                    </div>
                    <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/90 via-black/55 to-transparent px-2 pb-2 pt-6 text-xs text-white opacity-0 transition-none group-hover:opacity-100">
                        <div className="truncate">{data.title ?? filenameFromUrl(data.fullResUrl)}</div>
                        {destinationHost && (
                            <div
                                data-gif-destination-host={destinationHost}
                                className="mt-0.5 truncate font-mono text-white/75"
                            >
                                {destinationHost}
                            </div>
                        )}
                    </div>
                </Button>
            </SimpleTooltip>
        </div>
    );
}
