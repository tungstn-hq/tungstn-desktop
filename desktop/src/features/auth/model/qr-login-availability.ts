/** A qualification entry point, never a provider capability or production rollout. */
export function qrLoginDevelopmentServer(): string | null {
  if (!import.meta.env.DEV) return null;
  const configured = import.meta.env.VITE_TUNGSTN_QR_RENDEZVOUS_URL;
  if (typeof configured !== "string" || !configured) return null;
  try {
    const url = new URL(configured);
    if (url.protocol !== "https:" || url.username || url.password || url.hash || url.search) return null;
    return url.href;
  } catch {
    return null;
  }
}
