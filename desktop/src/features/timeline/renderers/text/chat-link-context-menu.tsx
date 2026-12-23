import { toast } from "sonner";
import { useCallback, useRef, type MouseEvent } from "react";
import { useTranslation } from "react-i18next";
import { Copy } from "lucide-react";
import { ContextMenuSurface } from "@/components/context-actions/context-menu-surface";
import { writeClipboardText } from "@/core/platform/clipboard";
import { cleanTrackingUrl } from "../../model/url-cleanup/clean-tracking-url";
import { resolveUrlCleanupPolicy } from "../../model/url-cleanup/use-url-cleanup-policy";

export function useChatLinkContextMenu(clientId: string) {
    const { t } = useTranslation();
    const trigger = useRef<HTMLSpanElement | null>(null);
    const link = useRef<HTMLAnchorElement | null>(null);
    const onContextMenu = useCallback((event: MouseEvent<HTMLElement>) => {
        const target = event.target instanceof Element ? event.target : null;
        const anchor = target?.closest<HTMLAnchorElement>("a[href]");
        if (!anchor || target?.closest(".mention-badge")) return;
        event.preventDefault();
        event.stopPropagation();
        link.current = anchor;
        // Only link gestures reach the menu trigger. Text selection and other
        // message actions keep their normal context-menu behavior.
        trigger.current?.dispatchEvent(new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            clientX: event.clientX,
            clientY: event.clientY,
        }));
    }, []);
    const contextMenu = (
        <ContextMenuSurface actions={[{
            kind: "item",
            id: "copy-chat-link",
            icon: Copy,
            label: t("timeline.message.actions.copyLink", { defaultValue: "Copy link" }),
            onSelect: () => {
                const href = link.current?.isConnected ? link.current.getAttribute("href") : null;
                const preserveCode = Boolean(link.current?.closest("pre, code"));
                if (href) void resolveUrlCleanupPolicy(clientId).then((policy) => (
                    writeClipboardText(preserveCode ? href : cleanTrackingUrl(href, policy).url)
                )).catch(() => {
                    toast.error(t("common.errors.copyFailed", { defaultValue: "Could not copy to clipboard. Please try again." }));
                });
            },
        }]}>
            <span ref={trigger} aria-hidden="true" className="hidden" />
        </ContextMenuSurface>
    );
    return { onContextMenu, contextMenu };
}
