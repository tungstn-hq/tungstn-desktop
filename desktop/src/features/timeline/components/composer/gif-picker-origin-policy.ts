import {
  aliasCachedRemoteAnimatedImagePreview,
  approveRemoteAnimatedImageForSession,
} from "../../model/remote-animated-image-cache";
import { normalizeProxyableRemoteAnimatedImageUrl } from "../../renderers/text/remote-animated-image";
import {
  isTrustedRemoteGifOriginMatch,
  normalizeExactTrustedRemoteGifOrigin,
  useTrustedRemoteGifOriginsStore,
} from "../../state/trusted-remote-gif-origins-store";
import { normalizeCustomSearchUrl } from "./gif-picker-search";
import { isAllowedDirectPreviewUrl } from "./use-proxied-gif-preview";

export interface PickerPreviewOriginPolicy {
  searchEndpointOrigin: string | null;
  trustedOrigins: readonly string[];
  manuallyApprovedUrls: Readonly<Record<string, boolean>>;
}

export interface UntrustedPickerOriginSummary {
  origin: string;
  host: string;
  count: number;
}

export type PickerPreviewClassification =
  | { kind: "direct" }
  | { kind: "allowed"; origin: string }
  | { kind: "untrusted"; origin: string; host: string }
  | { kind: "invalid" };

export function extractHttpsSearchEndpointOrigin(customSearchUrl: string | null): string | null {
  const normalized = normalizeCustomSearchUrl(customSearchUrl);
  if (!normalized) return null;
  try {
    const parsed = new URL(normalized);
    if (parsed.protocol !== "https:" || parsed.port !== "") return null;
    return normalizeExactTrustedRemoteGifOrigin(parsed.origin);
  } catch {
    return null;
  }
}

export function classifyPickerPreview(
  previewUrl: string,
  policy: PickerPreviewOriginPolicy,
): PickerPreviewClassification {
  const trimmed = previewUrl.trim();
  if (!trimmed) return { kind: "invalid" };
  if (isAllowedDirectPreviewUrl(trimmed)) return { kind: "direct" };

  const canonical = normalizeProxyableRemoteAnimatedImageUrl(trimmed);
  if (!canonical) return { kind: "invalid" };

  let origin: string;
  let host: string;
  try {
    const parsed = new URL(canonical);
    origin = parsed.origin;
    host = parsed.hostname;
  } catch {
    return { kind: "invalid" };
  }

  if (
    Object.hasOwn(policy.manuallyApprovedUrls, previewUrl)
    || Object.hasOwn(policy.manuallyApprovedUrls, canonical)
  ) {
    return { kind: "allowed", origin };
  }
  if (policy.searchEndpointOrigin && origin === policy.searchEndpointOrigin) {
    return { kind: "allowed", origin };
  }
  if (isTrustedRemoteGifOriginMatch(policy.trustedOrigins, origin)) {
    return { kind: "allowed", origin };
  }
  return { kind: "untrusted", origin, host };
}

export function summarizeUntrustedPickerOrigins(
  results: readonly { previewUrl: string }[],
  policy: PickerPreviewOriginPolicy,
): UntrustedPickerOriginSummary[] {
  const counts = new Map<string, UntrustedPickerOriginSummary>();
  for (const item of results) {
    const classified = classifyPickerPreview(item.previewUrl, policy);
    if (classified.kind !== "untrusted") continue;
    const existing = counts.get(classified.origin);
    if (existing) {
      existing.count += 1;
    } else {
      counts.set(classified.origin, {
        origin: classified.origin,
        host: classified.host,
        count: 1,
      });
    }
  }
  return Array.from(counts.values()).sort((left, right) => (
    right.count - left.count || left.host.localeCompare(right.host)
  ));
}

export function extractRemoteHostname(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return parsed.hostname || null;
  } catch {
    return null;
  }
}

export function prepareSentRemoteGifPreview({
  clientId,
  previewUrl,
  fullResUrl,
  customSearchUrl,
}: {
  clientId: string;
  previewUrl?: string | null;
  fullResUrl: string;
  customSearchUrl: string | null | undefined;
}): "approved-direct" | "aliased-preview" | "none" {
  if (!clientId) return "none";
  const canonicalFull = normalizeProxyableRemoteAnimatedImageUrl(fullResUrl);
  if (!canonicalFull) return "none";

  let fullOrigin: string;
  try {
    fullOrigin = new URL(canonicalFull).origin;
  } catch {
    return "none";
  }

  const searchEndpointOrigin = extractHttpsSearchEndpointOrigin(customSearchUrl ?? null);
  const trusted = (
    (searchEndpointOrigin !== null && fullOrigin === searchEndpointOrigin)
    || useTrustedRemoteGifOriginsStore.getState().isOriginTrusted(clientId, fullOrigin)
  );
  if (trusted) {
    approveRemoteAnimatedImageForSession(clientId, canonicalFull);
    return "approved-direct";
  }

  if (!previewUrl) return "none";
  return aliasCachedRemoteAnimatedImagePreview(clientId, previewUrl, canonicalFull)
    ? "aliased-preview"
    : "none";
}
