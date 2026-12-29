import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { StatusPanel } from "@/components/ui/status-panel";
import { useClientStore } from "@/stores/client-store";
import { useNavigationStore } from "./navigation-store";
import { retryEventNavigation, useEventNavigation } from "./event-navigation";

export function EventNavigationHost({ inline = false }: { inline?: boolean } = {}) {
  const { t } = useTranslation();
  const request = useEventNavigation((state) => state.request);
  const returning = useEventNavigation((state) => state.returning);
  const accounts = useClientStore((state) => state.clientIds);
  const pending = useNavigationStore((state) => state.pending);
  useEffect(() => {
    if (!returning || pending) return;
    const needsFocus = returning.inboxRow || returning.directory === "pins" || returning.timelineEventId || returning.searchEventId;
    if (!needsFocus) return;
    let frame = 0;
    const focus = () => {
      let target: HTMLElement | undefined;
      if (returning.inboxRow) {
        target = Array.from(document.querySelectorAll<HTMLElement>("[data-inbox-row]"))
          .find((row) => row.dataset.inboxRow === returning.inboxRow)
          ?? document.querySelector<HTMLElement>('[data-inbox-filter][aria-pressed="true"]') ?? undefined;
      }
      if (!target && returning.directory === "pins" && returning.destination.kind === "room") {
        const roomId = returning.destination.roomId;
        const panel = Array.from(document.querySelectorAll<HTMLElement>("[data-room-pins]"))
          .find(el => el.dataset.pinClient === returning.clientId && el.dataset.roomPins === roomId);
        const row = Array.from(panel?.querySelectorAll<HTMLElement>("[data-pin-event-id]") ?? [])
          .find(el => el.dataset.pinEventId === returning.pinEventId);
        const list = panel?.querySelector("ol");
        if (list && returning.panelScroll !== undefined) list.scrollTop = returning.panelScroll;
        target = row ?? (panel?.getAttribute("aria-busy") === "false"
          ? panel.querySelector<HTMLElement>("[data-close-pins]") ?? undefined : undefined);
      }
      if (!target && !returning.inboxRow && returning.directory !== "pins") {
        const surface = returning.threadRootId
          ? Array.from(document.querySelectorAll<HTMLElement>("[data-thread-root-id]")).find((pane) => pane.dataset.threadRootId === returning.threadRootId)
          : document;
        const selector = returning.searchEventId ? "[data-search-event-id]" : "[data-timeline-remote-event-id]";
        target = Array.from(surface?.querySelectorAll<HTMLElement>(selector) ?? []).find((element) => returning.searchEventId
          ? element.dataset.searchEventId === returning.searchEventId
          : element.dataset.timelineRemoteEventId === returning.timelineEventId);
        if (target && returning.linkHref) {
          const links = Array.from(target.querySelectorAll<HTMLAnchorElement>("a[href]"))
            .filter((anchor) => anchor.getAttribute("href") === returning.linkHref);
          target = links[returning.linkOrdinal ?? 0];
        }
      }
      if (!target && returning.searchUnavailable) target = document.querySelector<HTMLElement>("[data-message-search] input") ?? undefined;
      // Cached rows mount while TimelinePanel's refresh/placement layer is
      // inert. A connected anchor cannot receive focus until that layer settles.
      if (target && !target.closest('[inert], [hidden], [aria-hidden="true"]')) {
        const list = target.closest<HTMLElement>("[data-search-scroll]");
        if (list && returning.panelScroll !== undefined) list.scrollTop = returning.panelScroll;
        target.focus({ preventScroll: true });
        if (document.activeElement === target) useEventNavigation.setState({ returning: null });
      }
    };
    const observer = new MutationObserver(() => { cancelAnimationFrame(frame); frame = requestAnimationFrame(focus); });
    observer.observe(document.body, { subtree: true, childList: true, attributes: true,
      attributeFilter: ["inert", "hidden", "aria-hidden", "aria-busy", "class", "style", "tabindex"] });
    frame = requestAnimationFrame(focus);
    return () => { cancelAnimationFrame(frame); observer.disconnect(); };
  }, [pending, returning]);
  if (!request || (request.status === "ready" && !pending)) return null;
  const failed = request.status === "failed" || request.status === "choosing";
  const boundAccount = Boolean(request.notificationId || request.origin.inboxRow || request.origin.pinEventId);
  let message: string = t("navigation.event.loading", { defaultValue: "Opening message…" });
  if (failed) message = request.failure === "keys"
    ? t("navigation.event.keys", { defaultValue: "The encryption keys for this message are not available yet. Retry after recovering or receiving the keys." })
    : boundAccount ? t("navigation.event.accountUnavailable", { defaultValue: "This message is unavailable for this account." })
    : t("navigation.event.unavailable", { defaultValue: "This message is unavailable for this account. Retry, or choose another account." });
  return <div className={inline
    ? "pointer-events-auto w-full overflow-hidden rounded-sm bg-background shadow-sm"
    : "absolute inset-x-2 top-2 z-30 mx-auto max-w-xl overflow-hidden rounded-sm bg-background shadow-sm"}><StatusPanel role={failed ? "alert" : "status"} variant={failed ? "warning" : undefined}
    action={<div className="flex flex-wrap gap-2">
      {request.status === "failed" && <Button size="sm" variant="outline" onClick={() => retryEventNavigation()}>
        {t("common.actions.retry", { defaultValue: "Retry" })}
      </Button>}
      {failed && !boundAccount && accounts.filter((account) => request.status === "choosing" || account !== request.clientId).map((account) =>
        <Button key={account} size="sm" variant="outline" onClick={() => retryEventNavigation(account)}>
          {t("navigation.event.account", { defaultValue: "Open with {{account}}", account })}
        </Button>)}
    </div>}>
    {message}
  </StatusPanel></div>;
}
