import * as React from "react"
import { Avatar as AvatarPrimitive } from "radix-ui"

import { useAvatarMotionActive } from "@/components/avatar-motion"
import { useUserContextMenu } from "@/components/user-context-menu"
import { cn } from "@/lib/utils"
import { avatarCache, avatarCacheUrl } from "@/shared/avatar-cache"
import { AVATAR_FALLBACK_TEXT_SHADOW, avatarFallbackBackground } from "@/shared/avatar-gradient"
import type { AvatarThumbnailSize } from "@/shared/media-thumbnail-cache-url"
import { Button } from "./button"
import { AvatarMotionImage } from "./avatar-motion-image"

const AVATAR_INTERSECTION_ROOT_MARGIN = "640px 0px"
const INITIALS_CACHE_LIMIT = 2_000
const graphemeSegmenter = "Segmenter" in Intl
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null
const initialsCache = new Map<string, string>()

// ─── Radix primitives ────────────────────────────────────────────────────────

export type AvatarSize = AvatarThumbnailSize
type AvatarShape = "round" | "square"
export type AvatarAppearance = "default" | "space-rail"

function AvatarRoot({
    className,
    size = "md",
    shape = "round",
    appearance = "default",
    ...props
}: React.ComponentProps<typeof AvatarPrimitive.Root> & {
    size?: AvatarSize
    shape?: AvatarShape
    appearance?: AvatarAppearance
}) {
    return (
        <AvatarPrimitive.Root
            data-slot="avatar"
            data-size={size}
            data-shape={shape}
            data-appearance={appearance}
            className={cn(
                "group/avatar relative shrink-0 select-none overflow-hidden",
                appearance === "default" && [
                    "inline-flex",
                    shape === "round" ? "rounded-full" : "rounded-xl",
                    "data-[size=xs]:size-5 data-[size=sm]:size-6 data-[size=md]:size-8 data-[size=lg]:size-10 data-[size=xl]:size-12 data-[size=2xl]:size-14 data-[size=3xl]:size-16 data-[size=4xl]:size-20 data-[size=5xl]:size-24 data-[size=6xl]:size-28",
                    "after:absolute after:inset-0 after:rounded-[inherit] after:border after:border-border after:mix-blend-darken dark:after:mix-blend-lighten",
                ],
                appearance === "space-rail"
                    && "flex h-full w-full items-center justify-center rounded-[inherit] text-xs font-bold text-white",
                className
            )}
            {...props}
        />
    )
}

function AvatarImage({
    className,
    ...props
}: React.ComponentProps<typeof AvatarPrimitive.Image>) {
    return (
        <AvatarPrimitive.Image
            data-slot="avatar-image"
            className={cn("aspect-square size-full rounded-[inherit] object-cover", className)}
            {...props}
        />
    )
}

function AvatarFallback({
    className,
    ...props
}: React.ComponentProps<typeof AvatarPrimitive.Fallback>) {
    return (
        <AvatarPrimitive.Fallback
            data-slot="avatar-fallback"
            className={cn(
                "flex size-full items-center justify-center rounded-[inherit] bg-muted text-sm leading-none text-muted-foreground",
                "group-data-[size=xs]/avatar:text-xs group-data-[size=sm]/avatar:text-xs group-data-[size=xl]/avatar:text-base group-data-[size=2xl]/avatar:text-lg",
                className
            )}
            {...props}
        />
    )
}

function AvatarBadge({ className, ...props }: React.ComponentProps<"span">) {
    return (
        <span
            data-slot="avatar-badge"
            className={cn(
                "absolute right-0 bottom-0 z-10 inline-flex items-center justify-center rounded-full bg-primary text-primary-foreground bg-blend-color ring-2 ring-background select-none",
                "group-data-[size=xs]/avatar:size-1.5 group-data-[size=xs]/avatar:[&>svg]:hidden",
                "group-data-[size=sm]/avatar:size-2 group-data-[size=sm]/avatar:[&>svg]:hidden",
                "group-data-[size=md]/avatar:size-2.5 group-data-[size=md]/avatar:[&>svg]:size-2",
                "group-data-[size=lg]/avatar:size-3 group-data-[size=lg]/avatar:[&>svg]:size-2",
                "group-data-[size=xl]/avatar:size-3.5 group-data-[size=xl]/avatar:[&>svg]:size-2.5",
                "group-data-[size=2xl]/avatar:size-4 group-data-[size=2xl]/avatar:[&>svg]:size-3",
                "group-data-[size=3xl]/avatar:size-4.5 group-data-[size=3xl]/avatar:[&>svg]:size-3.5",
                "group-data-[size=4xl]/avatar:size-5 group-data-[size=4xl]/avatar:[&>svg]:size-4",
                "group-data-[size=5xl]/avatar:size-6 group-data-[size=5xl]/avatar:[&>svg]:size-5",
                "group-data-[size=6xl]/avatar:size-7 group-data-[size=6xl]/avatar:[&>svg]:size-6",
                className
            )}
            {...props}
        />
    )
}

function AvatarGroup({ className, ...props }: React.ComponentProps<"div">) {
    return (
        <div
            data-slot="avatar-group"
            className={cn(
                "group/avatar-group flex -space-x-2 *:data-[slot=avatar]:ring-2 *:data-[slot=avatar]:ring-background",
                className
            )}
            {...props}
        />
    )
}

function AvatarGroupCount({ className, ...props }: React.ComponentProps<"div">) {
    return (
        <div
            data-slot="avatar-group-count"
            className={cn(
                "relative flex size-8 shrink-0 items-center justify-center rounded-full bg-muted text-sm text-muted-foreground ring-2 ring-background",
                "group-has-data-[size=xs]/avatar-group:size-5 group-has-data-[size=sm]/avatar-group:size-6 group-has-data-[size=lg]/avatar-group:size-10 group-has-data-[size=xl]/avatar-group:size-12 group-has-data-[size=2xl]/avatar-group:size-14 group-has-data-[size=3xl]/avatar-group:size-16 group-has-data-[size=4xl]/avatar-group:size-20 group-has-data-[size=5xl]/avatar-group:size-24 group-has-data-[size=6xl]/avatar-group:size-28",
                "[&>svg]:size-4 group-has-data-[size=xs]/avatar-group:[&>svg]:size-2.5 group-has-data-[size=sm]/avatar-group:[&>svg]:size-3 group-has-data-[size=lg]/avatar-group:[&>svg]:size-5 group-has-data-[size=xl]/avatar-group:[&>svg]:size-6 group-has-data-[size=2xl]/avatar-group:[&>svg]:size-7 group-has-data-[size=3xl]/avatar-group:[&>svg]:size-8 group-has-data-[size=4xl]/avatar-group:[&>svg]:size-9 group-has-data-[size=5xl]/avatar-group:[&>svg]:size-10 group-has-data-[size=6xl]/avatar-group:[&>svg]:size-12",
                className
            )}
            {...props}
        />
    )
}

// ─── Smart wrapper ────────────────────────────────────────────────────────────

export interface AvatarProps {
    src?: string | null
    alt?: string
    /** Text used to derive the one-or-two-letter initials shown as fallback. */
    fallback?: string
    /** Exact fallback text for surfaces with an established initials treatment. */
    fallbackText?: string
    /** CSS colour applied to the fallback background. */
    fallbackColor?: string
    clientId?: string | null
    /** Matrix identity for user avatars. Room and space avatars omit this. */
    userId?: string | null
    roomId?: string
    size?: AvatarSize
    shape?: AvatarShape
    appearance?: AvatarAppearance
    /** Set false to disable animated avatar playback on hover/motion. */
    animated?: boolean
    onClick?: React.MouseEventHandler<HTMLSpanElement>
    className?: string
    fallbackClassName?: string
}

function firstGrapheme(value: string): string {
    const input = value.trim()
    if (!input) return ""

    if (graphemeSegmenter) {
        const first = graphemeSegmenter.segment(input)[Symbol.iterator]().next().value
        return (first?.segment ?? "").toUpperCase()
    }

    return (Array.from(input)[0] ?? "").toUpperCase()
}

function getInitials(text: string): string {
    const cached = initialsCache.get(text)
    if (cached !== undefined) return cached

    const words = text.trim().split(/\s+/).filter(Boolean)
    const initials = words.length === 0
        ? ""
        : words.length === 1
            ? firstGrapheme(words[0] ?? "")
            : `${firstGrapheme(words[0] ?? "")}${firstGrapheme(words[words.length - 1] ?? "")}`
    initialsCache.set(text, initials)
    if (initialsCache.size > INITIALS_CACHE_LIMIT) {
        const oldest = initialsCache.keys().next().value
        if (oldest !== undefined) initialsCache.delete(oldest)
    }
    return initials
}

function supportsIntersectionObserver(): boolean {
    return typeof window !== "undefined" && typeof window.IntersectionObserver === "function"
}

function useNearViewportImage(src: string | null | undefined, alreadyLoading: boolean) {
    const rootRef = React.useRef<HTMLSpanElement | null>(null)
    const [nearViewport, setNearViewport] = React.useState(() => alreadyLoading || !src || !supportsIntersectionObserver())

    React.useEffect(() => {
        if (!src) {
            setNearViewport(false)
            return undefined
        }
        if (alreadyLoading || !supportsIntersectionObserver()) {
            setNearViewport(true)
            return undefined
        }

        setNearViewport(false)
        const node = rootRef.current
        if (!node) {
            setNearViewport(true)
            return undefined
        }

        const observer = new window.IntersectionObserver((entries) => {
            if (!entries.some((entry) => entry.isIntersecting || entry.intersectionRatio > 0)) return
            setNearViewport(true)
            observer.disconnect()
        }, {
            rootMargin: AVATAR_INTERSECTION_ROOT_MARGIN,
        })

        observer.observe(node)
        return () => observer.disconnect()
    }, [alreadyLoading, src])

    return { nearViewport, rootRef }
}

/**
 * Primary avatar component. Handles lazy image presentation, initials
 * fallback, and per-user fallback colour. Matrix media and thumbnail caching
 * remain owned by matrix-sdk.
 */
function Avatar({
    src,
    alt = "",
    fallback = "",
    fallbackText,
    fallbackColor,
    clientId,
    userId,
    roomId,
    size = "md",
    shape = "round",
    appearance = "default",
    animated = true,
    onClick,
    className,
    fallbackClassName,
}: AvatarProps) {
    const motionActive = useAvatarMotionActive()
    const onContextMenu = useUserContextMenu(clientId, userId, alt || fallback, roomId)
    const preferredSrc = src ? avatarCacheUrl(src, { clientId, size, thumbnail: true }) : undefined
    const playbackUrl = animated && src
        ? avatarCacheUrl(src, {
            animatedOnly: true,
            clientId,
            size,
            thumbnail: false,
        })
        : undefined
    const [locallyHovered, setLocallyHovered] = React.useState(false)
    const preferredStatus = preferredSrc ? avatarCache.get(preferredSrc) : undefined
    const imageUrl = src && preferredStatus === "error"
        ? avatarCacheUrl(src, { clientId })
        : preferredSrc
    const status = imageUrl ? avatarCache.get(imageUrl) : undefined
    const { nearViewport, rootRef } = useNearViewportImage(imageUrl, status === "loading" || status === "ok")
    const skipImage = imageUrl && status === "error"
    const imageSrc = imageUrl && !skipImage && nearViewport ? imageUrl : undefined
    const fallbackStyle = fallbackColor
        ? {
            background: avatarFallbackBackground(fallbackColor),
            color: "#fff",
            textShadow: AVATAR_FALLBACK_TEXT_SHADOW,
        }
        : undefined
    const playbackStatus = playbackUrl ? avatarCache.get(playbackUrl) : undefined
    const showPlayback = Boolean(
        animated
        && (locallyHovered || motionActive)
        && playbackUrl
        && playbackUrl !== imageUrl
        && imageUrl === preferredSrc
        && !skipImage
        && playbackStatus !== "error"
    )
    const playbackImage = showPlayback && playbackUrl
        ? <AvatarMotionImage src={playbackUrl} />
        : null
    const hoverHandlers = animated
        ? {
            onPointerEnter: () => setLocallyHovered(true),
            onPointerLeave: () => setLocallyHovered(false),
        }
        : undefined

    const imageAlt = onClick ? "" : alt
    const imagePositionClassName = appearance === "space-rail" ? "absolute inset-0" : undefined
    const imageContent = imageSrc && status === "ok" ? (
        <img
            src={imageSrc}
            alt={imageAlt}
            loading="lazy"
            decoding="async"
            fetchPriority="low"
            className={cn(
                "aspect-square size-full rounded-[inherit] object-cover",
                appearance === "space-rail" && "absolute inset-0"
            )}
        />
    ) : (
        <>
            {imageSrc && (
                <AvatarImage
                    src={imageSrc}
                    alt={imageAlt}
                    loading="lazy"
                    decoding="async"
                    fetchPriority="low"
                    className={imagePositionClassName}
                    onLoadingStatusChange={(loadStatus) => {
                        if (!imageUrl) return
                        if (loadStatus === "loaded") avatarCache.markOk(imageUrl)
                        else if (loadStatus === "error") avatarCache.markError(imageUrl)
                    }}
                />
            )}
            <AvatarFallback
                style={fallbackStyle}
                className={cn(
                    appearance === "space-rail" && "text-xs font-bold text-white",
                    fallbackClassName
                )}
            >
                <span className="inline-block leading-none translate-y-[0.5px]">
                    {fallbackText ?? getInitials(fallback)}
                </span>
            </AvatarFallback>
        </>
    )
    const content = <>{imageContent}{playbackImage}</>

    return (
        <AvatarRoot
            ref={rootRef}
            asChild={Boolean(onClick)}
            size={size}
            shape={shape}
            appearance={appearance}
            className={className}
            onContextMenu={onContextMenu}
            {...hoverHandlers}
        >
            {onClick ? (
                <Button type="button" variant="ghost" size="inline" aria-label={alt || fallback} onClick={onClick}>
                    {content}
                </Button>
            ) : content}
        </AvatarRoot>
    )
}

export {
    Avatar,
    AvatarRoot,
    AvatarImage,
    AvatarFallback,
    AvatarBadge,
    AvatarGroup,
    AvatarGroupCount,
}
