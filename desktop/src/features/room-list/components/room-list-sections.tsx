import { scopedMediaUrl } from "@/shared/media-thumbnail-cache-url";
import { useEffect, useState } from "react";
import { BellOff } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
    SidebarHeader,
    SidebarTrigger,
} from "@/components/ui/sidebar";
import { RoomType, type RoomSummary, type SpaceSummary } from "@/core/types";
import { cn } from "@/lib/utils";
import {
    getImageLoadStatus,
    markImageLoadFailed,
    markImageLoaded,
    preloadImage,
} from "@/shared/image-load-cache";
import { SPACE_BANNER_ASPECT_CLASS } from "@/shared/space-banner";
import { colorFor } from "@/shared/user-presentation";
import { spaceUnreadKey, useNotificationStore } from "@/stores/notification-store";
import { SpaceContextMenu } from "@/features/spaces";
import { SimpleTooltip } from "@/components/ui/tooltip";

export { RoomListBody } from "./room-list-sections/room-list-body";

export function isVisibleRoom(room: RoomSummary): boolean {
    return !room.is_direct && (room.room_type === RoomType.Default || room.room_type === RoomType.VoipRoom);
}

export function sortWithCache(rooms: RoomSummary[], cachedIds: string[]): RoomSummary[] {
    const positions = new Map(cachedIds.map((id, index) => [id, index]));
    const fallbackPosition = cachedIds.length;

    return [...rooms].sort((a, b) => {
        const timestampDelta = (b.last_event_timestamp ?? 0) - (a.last_event_timestamp ?? 0);
        if (timestampDelta !== 0) return timestampDelta;
        return (positions.get(a.room_id) ?? fallbackPosition) - (positions.get(b.room_id) ?? fallbackPosition);
    });
}

export function SpaceHeader({
    space,
    onOpenSummary,
}: {
    space: SpaceSummary | null;
    onOpenSummary: () => void;
}) {
    const { t } = useTranslation();
    const spaceKey = space ? spaceUnreadKey(space.client_id, space.space_id) : null;
    const isSpaceMuted = useNotificationStore((state) =>
        spaceKey
            ? state.spaceNotifications[spaceKey]?.notification_mode === "Muted"
            : false,
    );
    const name = space?.display_name ?? t("roomList.spaceFallback", { defaultValue: "Space" });
    const openLabel = t("roomList.spaceHeader.open", { name, defaultValue: "Open {{name}}" });
    const bannerUrl = scopedMediaUrl(space?.client_id, space?.banner_url) ?? null;
    const fallbackColor = colorFor(name);
    const [bannerLoaded, setBannerLoaded] = useState(
        () => bannerUrl !== null && getImageLoadStatus(bannerUrl) === "ok",
    );
    const [bannerFailed, setBannerFailed] = useState(
        () => bannerUrl !== null && getImageLoadStatus(bannerUrl) === "error",
    );

    useEffect(() => {
        if (!bannerUrl) {
            setBannerLoaded(false);
            setBannerFailed(false);
            return;
        }

        const status = getImageLoadStatus(bannerUrl);
        setBannerLoaded(status === "ok");
        setBannerFailed(status === "error");
        if (status !== "ok" && status !== "error") preloadImage(bannerUrl);
    }, [bannerUrl]);

    const showBannerImage = Boolean(
        bannerUrl && !bannerFailed && getImageLoadStatus(bannerUrl) !== "error",
    );
    const fallbackBackground = `linear-gradient(180deg, ${fallbackColor} 0%, color-mix(in srgb, ${fallbackColor} 72%, black) 100%)`;
    const header = (
        <Button
            type="button"
            variant="sidebar"
            onClick={onOpenSummary}
            className={cn(
                "relative h-auto w-full shrink-0 overflow-hidden rounded-none border-0 border-b border-border p-0 text-left hover:opacity-95",
                SPACE_BANNER_ASPECT_CLASS,
            )}
            aria-label={openLabel}
        >
            <div
                className="absolute inset-0"
                style={{ background: fallbackBackground }}
            />

            {showBannerImage && bannerUrl && (
                <img
                    src={bannerUrl}
                    alt={name}
                    className={cn(
                        "absolute inset-0 h-full w-full object-cover object-top transition-opacity duration-100",
                        bannerLoaded ? "opacity-100" : "opacity-0",
                    )}
                    onLoad={() => {
                        markImageLoaded(bannerUrl);
                        setBannerLoaded(true);
                        setBannerFailed(false);
                    }}
                    onError={() => {
                        markImageLoadFailed(bannerUrl);
                        setBannerLoaded(false);
                        setBannerFailed(true);
                    }}
                />
            )}

            <div className="absolute inset-0 bg-linear-to-t from-black/70 via-black/35 to-black/10" />

            <div className="relative flex h-full w-full items-end gap-1.5 px-4 pb-2.5 text-white">
                <span className="truncate text-sm font-semibold drop-shadow-[0_1px_2px_rgba(0,0,0,0.7)]">
                    {name}
                </span>
                {isSpaceMuted && (
                    <BellOff
                        aria-hidden="true"
                        data-slot="space-header-muted-icon"
                        className="mb-0.5 h-3.5 w-3.5 shrink-0 text-white/80 drop-shadow-[0_1px_2px_rgba(0,0,0,0.7)]"
                    />
                )}
            </div>
        </Button>
    );

    const trigger = <SimpleTooltip content={openLabel} side="bottom">{header}</SimpleTooltip>;
    return space ? <SpaceContextMenu space={space}>{trigger}</SpaceContextMenu> : trigger;
}

export function RoomListHeader({
    isHomeMode,
    isOtherRoomsMode,
    activeSpace,
    onOpenSummary,
}: {
    isHomeMode: boolean;
    isOtherRoomsMode: boolean;
    activeSpace: SpaceSummary | null;
    onOpenSummary: () => void;
}) {
    const { t } = useTranslation();

    if (isOtherRoomsMode || isHomeMode) {
        const title = isOtherRoomsMode
            ? t("roomList.sidebar.otherRooms", { defaultValue: "Other rooms" })
            : t("roomList.sections.messages", { defaultValue: "Messages" });
        return (
            <SidebarHeader className="h-14 border-b border-border p-0">
                <div className="flex h-full min-w-0 items-center gap-1 px-2 py-2 group-data-[collapsible=icon]/sidebar:hidden">
                    <span className="min-w-0 flex-1 truncate px-2 text-md font-semibold text-foreground group-data-[collapsible=icon]/sidebar:hidden">
                        {title}
                    </span>
                    <div className="flex items-center gap-0.5">
                        <SidebarTrigger className="h-7 w-7 text-muted-foreground" />
                    </div>
                </div>
                <div className="hidden h-full items-center justify-center group-data-[collapsible=icon]/sidebar:flex">
                    <SidebarTrigger className="h-9 w-9" />
                </div>
            </SidebarHeader>
        );
    }

    return (
        <SidebarHeader className="border-b border-border p-0 group-data-[collapsible=icon]/sidebar:h-14">
            <div className="relative group-data-[collapsible=icon]/sidebar:hidden">
                <SpaceHeader
                    space={activeSpace}
                    onOpenSummary={onOpenSummary}
                />
                <SidebarTrigger className="absolute right-2 top-2 bg-black/25 text-white hover:bg-black/35 hover:text-white" />
            </div>
            <div className="hidden h-full items-center justify-center group-data-[collapsible=icon]/sidebar:flex">
                <SidebarTrigger className="h-9 w-9" />
            </div>
        </SidebarHeader>
    );
}
