import { fetchAuthenticatedGifSearch, fetchGifSearch } from "@/core/bridge/media";
import type { GifSearchEndpointKind } from "@/core/types";
import { isIpLiteralHost, isPublicImageHost } from "../../renderers/text/remote-animated-image";

const CONTROL_CHAR_OR_BACKSLASH_PATTERN = /[\u0000-\u001F\u007F-\u009F\\]/;

export interface GifSearchAuthOptions {
  useMatrixAuth?: boolean;
  clientId?: string | null;
}

export interface GifSearchHttpResult {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
}

/**
 * Parses and canonicalizes a public `https://` GIF search base URL.
 *
 * Mirrors Rust's `parse_canonical_https_gif_search_base_url`: lowercases host, strips default
 * `:443`, normalizes path dot-segments, trims trailing slashes, preserves non-root path prefixes,
 * and rejects credentials, query strings, fragments, control chars/backslashes, IP literals, and
 * non-public/local/single-label hosts.
 */
export function parseHttpsGifSearchBaseUrl(
  customBase: string,
): { baseUrl: string; origin: string } | null {
  if (typeof customBase !== "string" || CONTROL_CHAR_OR_BACKSLASH_PATTERN.test(customBase)) {
    return null;
  }
  const trimmed = customBase.trim();
  if (!trimmed || /\s/.test(trimmed) || trimmed.includes("?") || trimmed.includes("#")) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    if (parsed.search || parsed.hash) return null;
    if (
      !parsed.hostname
      || parsed.hostname.startsWith(".")
      || parsed.hostname.endsWith(".")
      || parsed.hostname.includes("..")
    ) {
      return null;
    }
    if (isIpLiteralHost(parsed.hostname) || !isPublicImageHost(parsed.hostname)) {
      return null;
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, "");
    return {
      baseUrl: `${parsed.origin}${cleanPath}`,
      origin: parsed.origin,
    };
  } catch {
    return null;
  }
}

export function isSameEndpointTarget(
  endpointUrl: string,
  parsedBase: { baseUrl: string; origin: string },
): boolean {
  if (typeof endpointUrl !== "string" || CONTROL_CHAR_OR_BACKSLASH_PATTERN.test(endpointUrl)) {
    return false;
  }
  try {
    const target = new URL(endpointUrl.trim());
    if (target.protocol !== "https:" || target.origin !== parsedBase.origin) {
      return false;
    }
    if (target.username || target.password) {
      return false;
    }
    return target.href.startsWith(`${parsedBase.baseUrl}/`);
  } catch {
    return false;
  }
}

function authExchangeRejectedError(status: number): Error {
  if (status === 403) {
    return new Error("Your Matrix homeserver is not authorized by this GIF search endpoint.");
  }
  if (status === 401) {
    return new Error("Matrix OpenID authentication was rejected by the GIF search endpoint.");
  }
  if (status === 404 || status === 405 || status === 501) {
    return new Error("This GIF search endpoint does not support Matrix OpenID authentication.");
  }
  if (status === 429) {
    return new Error("GIF search authentication was rate-limited. Please try again shortly.");
  }
  return new Error(`GIF search authentication failed with status ${status}`);
}

/**
 * Executes an unauthenticated Tenor v2 GIF search or featured-categories request via Rust's
 * SSRF-hardened public HTTPS client without issuing direct renderer `fetch()` requests.
 */
export async function fetchPublicGifSearchJson(
  customBase: string,
  endpoint: GifSearchEndpointKind,
  clientId?: string | null,
): Promise<GifSearchHttpResult> {
  const parsedBase = parseHttpsGifSearchBaseUrl(customBase);
  if (!parsedBase) {
    throw new Error("GIF search requires a public https:// URL.");
  }
  const normalizedClientId = clientId?.trim() || null;

  const result = await fetchGifSearch(
    normalizedClientId,
    parsedBase.baseUrl,
    endpoint,
  );
  if (result.outcome === "auth_exchange_rejected") {
    throw authExchangeRejectedError(result.status);
  }
  return {
    ok: result.status >= 200 && result.status < 300,
    status: result.status,
    json: async () => (result.body === null ? null : JSON.parse(result.body) as unknown),
  };
}

/**
 * Executes an authenticated Tenor v2 GIF search or featured-categories request via Rust.
 *
 * Matrix OpenID token minting, exchange, and Bearer token caching happen strictly inside
 * `tungstn-core`; neither token is ever exposed to the renderer.
 */
export async function fetchAuthenticatedGifSearchJson(
  customBase: string,
  endpoint: GifSearchEndpointKind,
  clientId: string | null | undefined,
): Promise<GifSearchHttpResult> {
  const normalizedClientId = clientId?.trim() ?? "";
  if (!normalizedClientId) {
    throw new Error("Sign in to a Matrix account to authenticate GIF search.");
  }
  const parsedBase = parseHttpsGifSearchBaseUrl(customBase);
  if (!parsedBase) {
    throw new Error("Matrix authentication requires a public https:// GIF search URL.");
  }

  const result = await fetchAuthenticatedGifSearch(
    normalizedClientId,
    parsedBase.baseUrl,
    endpoint,
  );
  if (result.outcome === "auth_exchange_rejected") {
    throw authExchangeRejectedError(result.status);
  }
  return {
    ok: result.status >= 200 && result.status < 300,
    status: result.status,
    json: async () => (result.body === null ? null : JSON.parse(result.body) as unknown),
  };
}
