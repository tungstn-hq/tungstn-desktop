import { isAllowedEmbedUrl } from "./embed-policy";
import { sniffMediaContentType } from "./media-protocol-utils";
import { MAX_URL_PREVIEW_THUMBNAIL_OUTPUT_BYTES } from "./remote-image-contract";
import { runRemoteImage } from "./remote-image-service";

export interface UrlPreviewRecord {
  url: string;
  title: string | null;
  description: string | null;
  image_url: string | null;
  site_name: string | null;
  author_name: string | null;
  embed_url: string | null;
}

export interface UrlPreviewServiceOptions {
  invokeSidecar: (url: string) => Promise<unknown>;
  transcodeThumbnail?: (bytes: Buffer) => Promise<Buffer>;
  now?: () => number;
}

export const URL_PREVIEW_BUSY_ERROR_MESSAGE = "URL preview service is busy";

const MAX_URL_LENGTH = 2048;
const MAX_TITLE_LENGTH = 1200;
const MAX_DESCRIPTION_LENGTH = 2400;
const MAX_AUTHOR_NAME_LENGTH = 600;
const MAX_SITE_NAME_LENGTH = 64;
const MAX_ACTIVE_FETCHES = 4;
const MAX_QUEUED_FETCHES = 16;
const MAX_CACHE_ENTRIES = 64;
const MAX_CACHE_BYTES = 8 * 1024 * 1024;
const POSITIVE_TTL_MS = 10 * 60 * 1000;
const NEGATIVE_TTL_MS = 30 * 1000;
const MAX_INPUT_THUMBNAIL_BYTES = 512 * 1024;
const MAX_INPUT_THUMBNAIL_BASE64_LENGTH = 4 * Math.ceil(MAX_INPUT_THUMBNAIL_BYTES / 3);
const MAX_THUMBNAIL_DATA_URL_LENGTH = MAX_INPUT_THUMBNAIL_BASE64_LENGTH + 32;
const THUMBNAIL_DATA_URL_RE = /^data:image\/(jpeg|png|gif|webp);base64,([A-Za-z0-9+/=]+)$/;

const DISALLOWED_URL_CHARS_RE = /[\u0000-\u0020\u007f-\u009f\\]|\s/;
const MAX_TIMESTAMP_TOKEN_LENGTH = 32;
const MAX_YOUTUBE_START_SECONDS = 9_999_999;

const YOUTUBE_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const VIMEO_ID_RE = /^[1-9]\d{0,15}$/;
const VIMEO_HASH_RE = /^[a-fA-F0-9]{1,32}$/;
const SPOTIFY_INTL_RE = /^intl-[a-z]{2}(?:-[a-z]{2})?$/;
const SPOTIFY_KINDS = new Set(["track", "album", "playlist", "episode", "show", "artist"]);
const SPOTIFY_ID_RE = /^[A-Za-z0-9]{1,64}$/;
const SOUNDCLOUD_SECRET_TOKEN_RE = /^s-[A-Za-z0-9_-]{1,64}$/;
const SAFE_SLUG_RE = /^[A-Za-z0-9._-]+$/;
const STATUS_ID_RE = /^[1-9]\d{0,23}$/;
const X_USERNAME_RE = /^[A-Za-z0-9_]{1,64}$/;

const YOUTUBE_WATCH_HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "music.youtube.com",
]);
const YOUTUBE_NOCOOKIE_HOSTS = new Set(["youtube-nocookie.com", "www.youtube-nocookie.com"]);
const VIMEO_HOSTS = new Set(["vimeo.com", "www.vimeo.com"]);
const SOUNDCLOUD_HOSTS = new Set(["soundcloud.com", "www.soundcloud.com", "m.soundcloud.com"]);
const SOUNDCLOUD_UTILITY_ROUTES = new Set([
  "discover",
  "stream",
  "library",
  "you",
  "upload",
  "settings",
  "signin",
  "login",
  "logout",
  "signup",
  "search",
  "charts",
  "pages",
  "terms-of-use",
  "mobile",
  "notifications",
  "messages",
  "pro",
  "go",
  "stations",
  "people",
]);
const X_HOSTS = new Set([
  "twitter.com",
  "www.twitter.com",
  "mobile.twitter.com",
  "x.com",
  "www.x.com",
  "mobile.x.com",
]);
const TIKTOK_HOSTS = new Set(["tiktok.com", "www.tiktok.com"]);

interface CacheEntry {
  value: UrlPreviewRecord | null;
  expiresAt: number;
  bytes: number;
}

type SlotOutcome = "acquired" | "busy" | "cleared";

interface QueuedTask {
  generation: number;
  grant: (outcome: SlotOutcome) => void;
}

function parseCleanHttpsUrl(rawUrl: string): URL | null {
  if (
    typeof rawUrl !== "string"
    || rawUrl.length === 0
    || rawUrl.length > MAX_URL_LENGTH
    || DISALLOWED_URL_CHARS_RE.test(rawUrl)
  ) {
    return null;
  }

  if (rawUrl.slice(0, 8).toLowerCase() !== "https://") {
    return null;
  }

  const afterScheme = rawUrl.slice(8);
  const authorityEnd = afterScheme.search(/[/?#]/);
  const authority = authorityEnd === -1 ? afterScheme : afterScheme.slice(0, authorityEnd);
  if (
    authority.length === 0
    || authority.includes("@")
    || authority.includes(":")
    || authority.startsWith(".")
    || authority.endsWith(".")
    || authority.includes("..")
  ) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }

  if (
    parsed.protocol !== "https:"
    || parsed.username !== ""
    || parsed.password !== ""
    || parsed.port !== ""
    || parsed.hostname.endsWith(".")
  ) {
    return null;
  }

  return parsed;
}

function cleanPathSegments(parsed: URL): string[] | null {
  const rawPath = parsed.pathname;
  if (!rawPath.startsWith("/")) return null;
  const withoutLeading = rawPath.slice(1);
  const trimmed = withoutLeading.endsWith("/")
    ? withoutLeading.slice(0, -1)
    : withoutLeading;
  if (trimmed.length === 0) return [];
  const segments = trimmed.split("/");
  if (segments.some((segment) => segment.length === 0)) return null;
  return segments;
}

function isValidSafeSlug(segment: string, maxLength: number): boolean {
  return segment.length >= 1
    && segment.length <= maxLength
    && segment !== "."
    && segment !== ".."
    && SAFE_SLUG_RE.test(segment);
}

function normalizeYouTubeTimestampSeconds(seconds: number): number | null {
  return Number.isSafeInteger(seconds) && seconds > 0 && seconds <= MAX_YOUTUBE_START_SECONDS
    ? seconds
    : null;
}

function parseYouTubeTimestampSeconds(value: string | null): number | null {
  const trimmed = value?.trim().toLowerCase();
  if (!trimmed || trimmed.length > MAX_TIMESTAMP_TOKEN_LENGTH) return null;

  if (/^\d+$/.test(trimmed)) {
    return normalizeYouTubeTimestampSeconds(Number.parseInt(trimmed, 10));
  }

  const clockMatch = /^(\d+):([0-5]?\d)(?::([0-5]?\d))?$/.exec(trimmed);
  if (clockMatch) {
    const first = clockMatch[1] ?? "0";
    const second = clockMatch[2] ?? "0";
    const third = clockMatch[3];
    const seconds = third
      ? (Number.parseInt(first, 10) * 3600) + (Number.parseInt(second, 10) * 60) + Number.parseInt(third, 10)
      : (Number.parseInt(first, 10) * 60) + Number.parseInt(second, 10);
    return normalizeYouTubeTimestampSeconds(seconds);
  }

  const durationMatch = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/.exec(trimmed);
  if (!durationMatch) return null;

  const [, hours = "0", minutes = "0", secondsPart = "0"] = durationMatch;
  const seconds = (Number.parseInt(hours, 10) * 3600)
    + (Number.parseInt(minutes, 10) * 60)
    + Number.parseInt(secondsPart, 10);
  return normalizeYouTubeTimestampSeconds(seconds);
}

function extractYouTubeStartSeconds(parsed: URL): number | null {
  const searchStart = parseYouTubeTimestampSeconds(parsed.searchParams.get("start"));
  if (searchStart !== null) return searchStart;

  const searchTimestamp = parseYouTubeTimestampSeconds(parsed.searchParams.get("t"));
  if (searchTimestamp !== null) return searchTimestamp;

  const hash = parsed.hash.startsWith("#") ? parsed.hash.slice(1) : parsed.hash;
  if (!hash) return null;

  const hashParams = new URLSearchParams(hash);
  return parseYouTubeTimestampSeconds(hashParams.get("start"))
    ?? parseYouTubeTimestampSeconds(hashParams.get("t"))
    ?? parseYouTubeTimestampSeconds(hash);
}

function canonicalizeYouTubeTarget(parsed: URL, segments: string[]): string | null {
  const host = parsed.hostname.toLowerCase();
  let videoId: string | null = null;

  if (host === "youtu.be") {
    const candidate = segments.length === 1 ? (segments[0] ?? "") : "";
    if (YOUTUBE_ID_RE.test(candidate)) videoId = candidate;
  } else if (YOUTUBE_WATCH_HOSTS.has(host)) {
    if (segments.length === 1 && segments[0] === "watch") {
      const values = parsed.searchParams.getAll("v");
      if (values.length === 1 && YOUTUBE_ID_RE.test(values[0] ?? "")) {
        videoId = values[0]!;
      }
    } else if (
      segments.length === 2
      && (segments[0] === "shorts" || segments[0] === "embed" || segments[0] === "live")
      && YOUTUBE_ID_RE.test(segments[1] ?? "")
    ) {
      videoId = segments[1]!;
    }
  } else if (YOUTUBE_NOCOOKIE_HOSTS.has(host)) {
    if (segments.length === 2 && segments[0] === "embed" && YOUTUBE_ID_RE.test(segments[1] ?? "")) {
      videoId = segments[1]!;
    }
  }

  if (!videoId) return null;
  const startSeconds = extractYouTubeStartSeconds(parsed);
  if (startSeconds !== null) {
    return `https://www.youtube.com/watch?v=${videoId}&start=${startSeconds}`;
  }
  return `https://www.youtube.com/watch?v=${videoId}`;
}

function canonicalizeVimeoTarget(parsed: URL, segments: string[]): string | null {
  const host = parsed.hostname.toLowerCase();
  const queryHashes = parsed.searchParams.getAll("h");
  if (queryHashes.length > 1) return null;
  const queryHash = queryHashes[0] ?? null;
  if (queryHash !== null && !VIMEO_HASH_RE.test(queryHash)) return null;

  let videoId: string | null = null;
  let pathHash: string | null = null;

  if (VIMEO_HOSTS.has(host)) {
    if (segments.length === 1 && VIMEO_ID_RE.test(segments[0] ?? "")) {
      videoId = segments[0]!;
    } else if (
      segments.length === 2
      && VIMEO_ID_RE.test(segments[0] ?? "")
      && VIMEO_HASH_RE.test(segments[1] ?? "")
    ) {
      videoId = segments[0]!;
      pathHash = segments[1]!;
    } else if (
      segments.length === 3
      && segments[0] === "channels"
      && isValidSafeSlug(segments[1] ?? "", 128)
      && VIMEO_ID_RE.test(segments[2] ?? "")
    ) {
      videoId = segments[2]!;
    } else if (
      segments.length === 4
      && segments[0] === "groups"
      && isValidSafeSlug(segments[1] ?? "", 128)
      && segments[2] === "videos"
      && VIMEO_ID_RE.test(segments[3] ?? "")
    ) {
      videoId = segments[3]!;
    } else if (
      segments.length === 4
      && segments[0] === "album"
      && VIMEO_ID_RE.test(segments[1] ?? "")
      && segments[2] === "video"
      && VIMEO_ID_RE.test(segments[3] ?? "")
    ) {
      videoId = segments[3]!;
    } else {
      return null;
    }
  } else if (host === "player.vimeo.com") {
    if (segments.length !== 2 || segments[0] !== "video" || !VIMEO_ID_RE.test(segments[1] ?? "")) {
      return null;
    }
    videoId = segments[1]!;
  } else {
    return null;
  }

  if (pathHash !== null && queryHash !== null && pathHash.toLowerCase() !== queryHash.toLowerCase()) {
    return null;
  }
  const resolvedHash = (pathHash ?? queryHash)?.toLowerCase() ?? null;
  return resolvedHash ? `https://vimeo.com/${videoId}/${resolvedHash}` : `https://vimeo.com/${videoId}`;
}

function canonicalizeSpotifyTarget(parsed: URL, segments: string[]): string | null {
  if (parsed.hostname.toLowerCase() !== "open.spotify.com") return null;
  let kind: string;
  let id: string;
  if (segments.length === 3 && SPOTIFY_INTL_RE.test(segments[0] ?? "")) {
    kind = segments[1] ?? "";
    id = segments[2] ?? "";
  } else if (segments.length === 2) {
    kind = segments[0] ?? "";
    id = segments[1] ?? "";
  } else {
    return null;
  }
  if (!SPOTIFY_KINDS.has(kind) || !SPOTIFY_ID_RE.test(id)) return null;
  return `https://open.spotify.com/${kind}/${id}`;
}

function canonicalizeSoundCloudTarget(parsed: URL, segments: string[]): string | null {
  if (!SOUNDCLOUD_HOSTS.has(parsed.hostname.toLowerCase())) return null;
  if (segments.length !== 2 && segments.length !== 3) return null;
  if (!segments.every((segment) => isValidSafeSlug(segment, 200))) return null;
  if (SOUNDCLOUD_UTILITY_ROUTES.has((segments[0] ?? "").toLowerCase())) return null;

  const queryTokens = parsed.searchParams.getAll("secret_token");
  if (queryTokens.length > 1) return null;
  const querySecretToken = queryTokens[0] ?? null;
  if (querySecretToken !== null && !SOUNDCLOUD_SECRET_TOKEN_RE.test(querySecretToken)) {
    return null;
  }

  const secondSegment = segments[1] ?? "";
  const thirdSegment = segments[2] ?? "";
  const pathSecretToken = segments.length === 3
    && secondSegment.toLowerCase() !== "sets"
    && SOUNDCLOUD_SECRET_TOKEN_RE.test(thirdSegment)
    ? thirdSegment
    : null;

  if (pathSecretToken !== null && querySecretToken !== null && pathSecretToken !== querySecretToken) {
    return null;
  }

  const base = `https://soundcloud.com/${segments.join("/")}`;
  if (pathSecretToken === null && querySecretToken !== null) {
    return `${base}?secret_token=${querySecretToken}`;
  }
  return base;
}

function canonicalizeXTarget(parsed: URL, segments: string[]): string | null {
  if (!X_HOSTS.has(parsed.hostname.toLowerCase())) return null;
  if (
    segments.length === 4
    && segments[0] === "i"
    && segments[1] === "web"
    && segments[2] === "status"
    && STATUS_ID_RE.test(segments[3] ?? "")
  ) {
    return `https://x.com/i/status/${segments[3]!}`;
  }
  if (segments.length === 3 && segments[1] === "status" && STATUS_ID_RE.test(segments[2] ?? "")) {
    const user = segments[0] ?? "";
    if (user === "i" || X_USERNAME_RE.test(user)) {
      return `https://x.com/${user}/status/${segments[2]!}`;
    }
  }
  return null;
}

function canonicalizeTikTokTarget(parsed: URL, segments: string[]): string | null {
  if (!TIKTOK_HOSTS.has(parsed.hostname.toLowerCase())) return null;
  if (segments.length !== 3 || segments[1] !== "video") return null;
  const handle = segments[0] ?? "";
  if (!handle.startsWith("@")) return null;
  const user = handle.slice(1);
  if (!isValidSafeSlug(user, 64) || !STATUS_ID_RE.test(segments[2] ?? "")) return null;
  return `https://www.tiktok.com/@${user}/video/${segments[2]!}`;
}

export function canonicalizeOEmbedTargetUrl(rawUrl: string): string | null {
  const parsed = parseCleanHttpsUrl(rawUrl);
  if (!parsed) return null;
  const segments = cleanPathSegments(parsed);
  if (!segments) return null;

  return canonicalizeYouTubeTarget(parsed, segments)
    ?? canonicalizeVimeoTarget(parsed, segments)
    ?? canonicalizeSpotifyTarget(parsed, segments)
    ?? canonicalizeSoundCloudTarget(parsed, segments)
    ?? canonicalizeXTarget(parsed, segments)
    ?? canonicalizeTikTokTarget(parsed, segments);
}

function utf8ByteLengthForCodePoint(codePoint: number): number {
  if (codePoint <= 0x7f) return 1;
  if (codePoint <= 0x7ff) return 2;
  if (codePoint <= 0xffff) return 3;
  return 4;
}

function clampStringLength(value: string, maxLength: number): string {
  if (value.length <= maxLength && Buffer.byteLength(value, "utf8") <= maxLength) {
    return value;
  }
  let utf8Bytes = 0;
  let endIndex = 0;
  for (let index = 0; index < value.length; ) {
    const codePoint = value.codePointAt(index)!;
    const codeUnits = codePoint > 0xffff ? 2 : 1;
    const nextBytes = utf8ByteLengthForCodePoint(codePoint);
    if (endIndex + codeUnits > maxLength || utf8Bytes + nextBytes > maxLength) {
      break;
    }
    endIndex += codeUnits;
    utf8Bytes += nextBytes;
    index += codeUnits;
  }
  return value.slice(0, endIndex).trimEnd();
}

function boundedNullableString(value: unknown, maxLength: number): string | null {
  if (typeof value !== "string" || value.length === 0) return null;
  const clamped = clampStringLength(value, maxLength);
  return clamped.length > 0 ? clamped : null;
}

function extractUrlArg(args: unknown): string | null {
  let candidate: unknown = null;
  if (typeof args === "object" && args !== null && !Array.isArray(args)) {
    candidate = (args as { url?: unknown }).url;
  } else if (Array.isArray(args) && args.length === 1) {
    candidate = args[0];
  }
  if (typeof candidate !== "string" || candidate.length === 0 || candidate.length > MAX_URL_LENGTH) {
    return null;
  }
  return candidate;
}

function estimateEntryBytes(url: string, value: UrlPreviewRecord | null): number {
  let chars = url.length;
  if (value) {
    chars += value.url.length;
    chars += value.title?.length ?? 0;
    chars += value.description?.length ?? 0;
    chars += value.image_url?.length ?? 0;
    chars += value.site_name?.length ?? 0;
    chars += value.author_name?.length ?? 0;
    chars += value.embed_url?.length ?? 0;
  }
  return chars * 2 + 128;
}

export class UrlPreviewService {
  private readonly invokeSidecar: (url: string) => Promise<unknown>;
  private readonly transcodeThumbnail: (bytes: Buffer) => Promise<Buffer>;
  private readonly now: () => number;

  private readonly cache = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<string, Promise<UrlPreviewRecord | null>>();
  private readonly queue: QueuedTask[] = [];
  private active = 0;
  private cacheBytes = 0;
  private generation = 0;

  constructor(options: UrlPreviewServiceOptions) {
    this.invokeSidecar = options.invokeSidecar;
    this.transcodeThumbnail = options.transcodeThumbnail
      ?? ((bytes) => runRemoteImage({ kind: "url-preview-thumbnail" }, bytes));
    this.now = options.now ?? (() => Date.now());
  }

  clear(): void {
    this.generation += 1;
    this.cache.clear();
    this.cacheBytes = 0;
    this.inFlight.clear();
    while (this.queue.length > 0) {
      const next = this.queue.shift();
      next?.grant("cleared");
    }
  }

  async fetch(args: unknown): Promise<UrlPreviewRecord | null> {
    const rawUrl = extractUrlArg(args);
    if (!rawUrl) return null;

    const canonicalKey = canonicalizeOEmbedTargetUrl(rawUrl);
    if (!canonicalKey) return null;

    const cached = this.readCache(canonicalKey);
    if (cached !== undefined) return cached;

    const existing = this.inFlight.get(canonicalKey);
    if (existing) return existing;

    if (this.active >= MAX_ACTIVE_FETCHES && this.queue.length >= MAX_QUEUED_FETCHES) {
      throw new Error(URL_PREVIEW_BUSY_ERROR_MESSAGE);
    }

    const startGeneration = this.generation;
    const promise = this.runFetch(canonicalKey, startGeneration).finally(() => {
      if (this.inFlight.get(canonicalKey) === promise) {
        this.inFlight.delete(canonicalKey);
      }
    });

    this.inFlight.set(canonicalKey, promise);
    return promise;
  }

  private acquireSlot(startGeneration: number): SlotOutcome | Promise<SlotOutcome> {
    if (this.generation !== startGeneration) return "cleared";
    if (this.active < MAX_ACTIVE_FETCHES) {
      this.active += 1;
      return "acquired";
    }
    if (this.queue.length >= MAX_QUEUED_FETCHES) {
      return "busy";
    }
    return new Promise<SlotOutcome>((resolve) => {
      this.queue.push({ generation: startGeneration, grant: resolve });
    });
  }

  private releaseSlot(): void {
    while (this.queue.length > 0) {
      const next = this.queue.shift()!;
      if (next.generation !== this.generation) {
        next.grant("cleared");
        continue;
      }
      next.grant("acquired");
      return;
    }
    this.active = Math.max(0, this.active - 1);
  }

  private async runFetch(canonicalKey: string, startGeneration: number): Promise<UrlPreviewRecord | null> {
    const slot = this.acquireSlot(startGeneration);
    const outcome = typeof slot === "string" ? slot : await slot;
    if (outcome === "busy") {
      throw new Error(URL_PREVIEW_BUSY_ERROR_MESSAGE);
    }
    if (outcome !== "acquired") return null;

    try {
      if (this.generation !== startGeneration) return null;
      const raw = await this.invokeSidecar(canonicalKey);
      if (this.generation !== startGeneration) return null;

      const normalized = await this.normalizeSidecarResult(raw);
      if (this.generation !== startGeneration) return null;

      this.writeCache(canonicalKey, normalized);
      return normalized;
    } finally {
      this.releaseSlot();
    }
  }

  private async normalizeSidecarResult(raw: unknown): Promise<UrlPreviewRecord | null> {
    if (raw === null || raw === undefined || typeof raw !== "object" || Array.isArray(raw)) {
      return null;
    }
    const candidate = raw as Record<string, unknown>;
    const rawCanonicalUrl = typeof candidate.url === "string" ? candidate.url : "";
    const parsedCanonical = parseCleanHttpsUrl(rawCanonicalUrl);
    if (!parsedCanonical || parsedCanonical.hash !== "") return null;
    if (canonicalizeOEmbedTargetUrl(rawCanonicalUrl) === null) return null;
    const canonicalUrl = parsedCanonical.toString();

    const title = boundedNullableString(candidate.title, MAX_TITLE_LENGTH);
    const description = boundedNullableString(candidate.description, MAX_DESCRIPTION_LENGTH);
    const siteName = boundedNullableString(candidate.site_name, MAX_SITE_NAME_LENGTH);
    const authorName = boundedNullableString(candidate.author_name, MAX_AUTHOR_NAME_LENGTH);
    const rawEmbedUrl = typeof candidate.embed_url === "string" && candidate.embed_url.length > 0
      ? candidate.embed_url
      : null;
    const embedUrl = rawEmbedUrl && isAllowedEmbedUrl(rawEmbedUrl) ? rawEmbedUrl : null;
    const imageUrl = await this.transcodeImageUrl(candidate.image_url);

    if (
      title === null
      && description === null
      && imageUrl === null
      && authorName === null
      && embedUrl === null
    ) {
      return null;
    }

    return {
      url: canonicalUrl,
      title,
      description,
      image_url: imageUrl,
      site_name: siteName,
      author_name: authorName,
      embed_url: embedUrl,
    };
  }

  private async transcodeImageUrl(rawImageUrl: unknown): Promise<string | null> {
    if (
      typeof rawImageUrl !== "string"
      || rawImageUrl.length === 0
      || rawImageUrl.length > MAX_THUMBNAIL_DATA_URL_LENGTH
    ) {
      return null;
    }
    const match = THUMBNAIL_DATA_URL_RE.exec(rawImageUrl);
    if (!match) return null;

    const base64Data = match[2] ?? "";
    if (base64Data.length === 0 || base64Data.length > MAX_INPUT_THUMBNAIL_BASE64_LENGTH) {
      return null;
    }

    const inputBytes = Buffer.from(base64Data, "base64");
    if (inputBytes.length === 0 || inputBytes.length > MAX_INPUT_THUMBNAIL_BYTES) {
      return null;
    }

    try {
      const webpBytes = await this.transcodeThumbnail(inputBytes);
      if (
        !Buffer.isBuffer(webpBytes)
        || webpBytes.length === 0
        || webpBytes.length > MAX_URL_PREVIEW_THUMBNAIL_OUTPUT_BYTES
        || sniffMediaContentType(webpBytes) !== "image/webp"
      ) {
        return null;
      }
      return `data:image/webp;base64,${webpBytes.toString("base64")}`;
    } catch {
      return null;
    }
  }

  private pruneExpired(nowMs: number): void {
    for (const [key, entry] of this.cache.entries()) {
      if (nowMs >= entry.expiresAt) {
        this.cache.delete(key);
        this.cacheBytes = Math.max(0, this.cacheBytes - entry.bytes);
      }
    }
  }

  private readCache(url: string): UrlPreviewRecord | null | undefined {
    const entry = this.cache.get(url);
    if (!entry) return undefined;
    const nowMs = this.now();
    if (nowMs >= entry.expiresAt) {
      this.cache.delete(url);
      this.cacheBytes = Math.max(0, this.cacheBytes - entry.bytes);
      return undefined;
    }
    this.cache.delete(url);
    this.cache.set(url, entry);
    return entry.value;
  }

  private writeCache(url: string, value: UrlPreviewRecord | null): void {
    const nowMs = this.now();
    this.pruneExpired(nowMs);

    const existing = this.cache.get(url);
    if (existing) {
      this.cache.delete(url);
      this.cacheBytes = Math.max(0, this.cacheBytes - existing.bytes);
    }

    const bytes = estimateEntryBytes(url, value);
    if (bytes > MAX_CACHE_BYTES) return;

    while (
      this.cache.size >= MAX_CACHE_ENTRIES
      || (this.cacheBytes + bytes > MAX_CACHE_BYTES && this.cache.size > 0)
    ) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.cache.get(oldestKey);
      this.cache.delete(oldestKey);
      if (oldest) {
        this.cacheBytes = Math.max(0, this.cacheBytes - oldest.bytes);
      }
    }

    const ttlMs = value ? POSITIVE_TTL_MS : NEGATIVE_TTL_MS;
    this.cache.set(url, { value, expiresAt: nowMs + ttlMs, bytes });
    this.cacheBytes += bytes;
  }
}
