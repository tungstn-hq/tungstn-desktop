import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { TimelineItemData } from "@/core/types";
import type { ScrollPanel } from "./scroll-panel";

function isStartMarkerInView(scrollNode: HTMLElement, marker: HTMLElement): boolean {
    const viewport = scrollNode.getBoundingClientRect();
    const bounds = marker.getBoundingClientRect();
    if (viewport.height === 0 && bounds.height === 0) {
        const maxScrollTop = Math.max(0, scrollNode.scrollHeight - scrollNode.clientHeight);
        return Math.min(scrollNode.scrollTop, maxScrollTop) <= 0;
    }
    return bounds.bottom > viewport.top && bounds.top < viewport.bottom;
}

export function useTimelinePredecessorBanner({
    enabled,
    hitStart,
    initialPresentationPending,
    items,
    panelElementRef,
    scrollPanelRef,
    viewKey,
}: {
    enabled: boolean;
    hitStart: boolean;
    initialPresentationPending: boolean;
    items: TimelineItemData[];
    panelElementRef: RefObject<HTMLDivElement | null>;
    scrollPanelRef: RefObject<ScrollPanel | null>;
    viewKey: string;
}) {
    const bannerRef = useRef<HTMLDivElement | null>(null);
    const [startMarkerVisible, setStartMarkerVisible] = useState(false);

    useLayoutEffect(() => {
        const panel = panelElementRef.current;
        const banner = bannerRef.current;
        if (!enabled || !panel || !banner) {
            panel?.style.removeProperty("--timeline-predecessor-banner-height");
            return;
        }

        const syncHeight = () => {
            const height = banner.offsetHeight || banner.getBoundingClientRect().height;
            if (height > 0) {
                panel.style.setProperty("--timeline-predecessor-banner-height", `${height}px`);
            }
        };

        syncHeight();
        if (typeof ResizeObserver !== "function") return;

        const observer = new ResizeObserver(syncHeight);
        observer.observe(banner);
        return () => observer.disconnect();
    }, [enabled, panelElementRef]);

    useLayoutEffect(() => {
        if (!enabled) {
            setStartMarkerVisible(false);
            return;
        }

        const scrollNode = scrollPanelRef.current?.getScrollNode();
        const marker = scrollNode?.querySelector<HTMLElement>("[data-timeline-start]") ?? null;
        if (!scrollNode || !marker) {
            setStartMarkerVisible(false);
            return;
        }

        const syncVisibility = () => {
            setStartMarkerVisible(isStartMarkerInView(scrollNode, marker));
        };

        syncVisibility();
        scrollNode.addEventListener("scroll", syncVisibility, { passive: true });

        let observer: IntersectionObserver | null = null;
        if (typeof IntersectionObserver === "function") {
            observer = new IntersectionObserver(
                (entries) => {
                    const entry = entries[entries.length - 1];
                    if (entry) setStartMarkerVisible(entry.isIntersecting);
                },
                { root: scrollNode, threshold: 0 },
            );
            observer.observe(marker);
        }

        return () => {
            scrollNode.removeEventListener("scroll", syncVisibility);
            observer?.disconnect();
        };
    }, [enabled, hitStart, initialPresentationPending, items, scrollPanelRef, viewKey]);

    return {
        bannerRef,
        startMarkerVisible: enabled && startMarkerVisible,
    };
}
