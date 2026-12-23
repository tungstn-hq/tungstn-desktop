import { getElectronApi } from "./electron-api";

const allowedExternalProtocols = new Set([
  "callto:",
  "geo:",
  "http:",
  "https:",
  "mailto:",
  "matrix:",
  "sms:",
  "tel:",
  "xmpp:",
]);

export function normalizeExternalUrl(rawUrl: string): string | null {
  try {
    const url = new URL(rawUrl, window.location.href);
    if (!allowedExternalProtocols.has(url.protocol)) return null;
    return url.toString();
  } catch {
    return null;
  }
}

export function openExternalUrl(rawUrl: string): boolean {
  const url = normalizeExternalUrl(rawUrl);
  if (!url) return false;

  const api = getElectronApi();
  if (api?.openExternal) {
    api.openExternal(url);
    return true;
  }

  window.open(url, "_blank", "noopener,noreferrer");
  return true;
}

// Window-open requests carry no reliable initiating frame. Forward link activations
// here so the main process can authenticate the actual top-level IPC sender.
export function registerExternalLinkClicks(): void {
  const forward = (event: MouseEvent) => {
    if (event.defaultPrevented || !(event.target instanceof Element)) return;
    const anchor = event.target.closest<HTMLAnchorElement>("a[href]");
    if (!anchor || anchor.hasAttribute("download")) return;
    const modifiedClick = event.button === 1 || event.ctrlKey || event.metaKey || event.shiftKey;
    if (!modifiedClick && anchor.target !== "_blank") return;
    const api = getElectronApi();
    const url = normalizeExternalUrl(anchor.href);
    if (api?.openExternal && url) {
      event.preventDefault();
      api.openExternal(url);
    }
  };
  document.addEventListener("click", forward);
  document.addEventListener("auxclick", (event) => { if (event.button === 1) forward(event); });
}
