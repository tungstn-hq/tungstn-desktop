import { cleanTrackingUrl } from "./clean-tracking-url";
import type { UrlCleanupPolicy } from "./policy";

function sameDestination(label: string, href: string): boolean {
    if (!/^https?:\/\//i.test(label)) return false;
    try { return new URL(label).href === new URL(href).href; } catch { return false; }
}

/** Only accepts HTML that has already passed through the Matrix sanitizer. */
export function cleanMessageAnchors(html: string, policy: UrlCleanupPolicy): string {
    if (!policy.enabled || typeof document === "undefined" || !/<a\s/i.test(html)) return html;
    const template = document.createElement("template");
    template.innerHTML = html;
    let changed = false;
    for (const anchor of template.content.querySelectorAll("a[href]")) {
        if (anchor.closest("pre, code")) continue;
        const href = anchor.getAttribute("href")!;
        const result = cleanTrackingUrl(href, policy);
        if (!result.changed) continue;
        const label = anchor.textContent ?? "";
        // Author-written labels, nested formatting, emoji and mentions survive.
        if (anchor.childNodes.length === 1 && anchor.firstChild?.nodeType === 3 && sameDestination(label, href)) {
            anchor.textContent = cleanTrackingUrl(label, policy).url;
        }
        anchor.setAttribute("href", result.url);
        changed = true;
    }
    return changed ? template.innerHTML : html;
}
