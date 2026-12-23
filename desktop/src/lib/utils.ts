/**
 * cn() utility — merges Tailwind classes with conflict resolution.
 * This is the standard shadcn/ui utility.
 */

import { type ClassValue, clsx } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/**
 * Convert an mxc:// URI to an HTTP(S) URL using the unauthenticated
 * Matrix media endpoint. Mirrors what matrix-js-sdk's getHttpUriForMxc()
 * does when useAuthentication=false.
 *
 * For thumbnails, pass width/height which will request server-side cropping.
 * The server names embedded in the MXC URI are used directly so federation
 * works across homeservers.
 */
export function mxcToHttp(
  mxc: string | null | undefined,
  opts?: { width?: number; height?: number },
): string | null {
  if (!mxc?.startsWith("mxc://")) return null;
  const rest = mxc.slice(6); // strip "mxc://"
  const slash = rest.indexOf("/");
  if (slash === -1) return null;
  const serverName = rest.slice(0, slash);
  const mediaId = rest.slice(slash + 1);
  if (!serverName || !mediaId) return null;

  const base = `https://${serverName}/_matrix/media/v3`;
  if (opts?.width || opts?.height) {
    const w = opts.width ?? 96;
    const h = opts.height ?? 96;
    return `${base}/thumbnail/${serverName}/${mediaId}?width=${w}&height=${h}&method=crop`;
  }
  return `${base}/download/${serverName}/${mediaId}`;
}
