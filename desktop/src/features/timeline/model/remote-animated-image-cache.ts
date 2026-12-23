import {
  getRemoteAnimatedImageLoader,
  type LoadRemoteAnimatedImageOptions,
  type RemoteAnimatedImageFailureReason,
  type RemoteAnimatedImageLoader,
  type RemoteAnimatedImageMimeType,
  type RemoteAnimatedImageResult,
} from "@/core/platform/remote-animated-image";
import { normalizeProxyableRemoteAnimatedImageUrl } from "../renderers/text/remote-animated-image";

export const MAX_REMOTE_ANIMATED_IMAGE_BYTES = 16 * 1024 * 1024;
export const MAX_CACHEABLE_ENTRY_BYTES = 12 * 1024 * 1024;
export const MAX_CACHED_PREVIEWS = 96;
export const MAX_CACHED_BYTES = 64 * 1024 * 1024;
export const POSITIVE_TTL_MS = 10 * 60 * 1000;
export const MAX_NEGATIVE_ENTRIES = 128;
export const NEGATIVE_TTL_MS = 30 * 1000;
export const MAX_CONCURRENT_PREVIEW_REQUESTS = 4;
export const MAX_SESSION_APPROVED_URLS = 128;
export const MAX_PREVIEW_ALIASES = 64;

const KEY_SEPARATOR = "\u001f";

const KNOWN_FAILURE_REASONS = new Set<RemoteAnimatedImageFailureReason>([
  "invalid_url",
  "unsupported_scheme",
  "blocked_host",
  "unsupported_extension",
  "redirect_blocked",
  "http_status",
  "too_large",
  "unsupported_mime",
  "invalid_image_header",
  "frame_too_large",
  "too_many_frames",
  "total_pixel_limit",
  "timeout",
  "network_error",
  "queue_full",
  "cleared",
  "unavailable",
]);

export interface RemoteAnimatedImageHandle {
  objectUrl: string;
  mimeType: RemoteAnimatedImageMimeType;
  readonly isPreviewAlias: boolean;
  readBytes: () => Promise<Uint8Array>;
  release: () => void;
}

export type RemoteAnimatedImageLoadPriority = "normal" | "high";

export type RemoteAnimatedImageLoadResult =
  | { ok: true; handle: RemoteAnimatedImageHandle }
  | { ok: false; reason: RemoteAnimatedImageFailureReason; retryable: boolean };

export interface LoadRemoteAnimatedImageForClientOptions {
  bypassNegativeCache?: boolean;
  priority?: RemoteAnimatedImageLoadPriority;
  isCancelled?: () => boolean;
  loader?: RemoteAnimatedImageLoader;
}

export class PreviewCancelledError extends Error {
  constructor() {
    super("Preview request cancelled");
    this.name = "PreviewCancelledError";
  }
}

interface BlobEntry {
  clientId: string;
  sourceKey: string;
  blob: Blob | null;
  objectUrl: string;
  mimeType: RemoteAnimatedImageMimeType;
  bytes: number;
  expiresAt: number;
  refCount: number;
  evicted: boolean;
  revoked: boolean;
  cached: boolean;
}

interface NegativeCacheEntry {
  reason: RemoteAnimatedImageFailureReason;
  expiresAt: number;
}

interface Waiter {
  isCancelled: () => boolean;
  resolve: (result: RemoteAnimatedImageLoadResult) => void;
  reject: (error: unknown) => void;
}

interface InFlightEntry {
  clientId: string;
  startGlobal: number;
  startClient: number;
  bypassNegativeCache: boolean;
  waiters: Waiter[];
}

interface QueuedPreviewJob {
  clientId: string;
  cancelled: () => boolean;
  run: () => void;
  cancel: () => void;
  onCleared: () => void;
}

const positiveCache = new Map<string, BlobEntry>();
const previewAliases = new Map<string, BlobEntry>();
const negativeCache = new Map<string, NegativeCacheEntry>();
const inFlight = new Map<string, InFlightEntry>();
const allInFlight = new Set<InFlightEntry>();
const liveEntriesByClient = new Map<string, Set<BlobEntry>>();
const sessionApprovedUrls = new Set<string>();
const clientGenerations = new Map<string, number>();

const highPriorityQueue: QueuedPreviewJob[] = [];
const normalPriorityQueue: QueuedPreviewJob[] = [];

let cachedBytes = 0;
let activeRequests = 0;
let globalGeneration = 0;
let queueGeneration = 0;

function buildCacheKey(clientId: string, canonicalUrl: string): string {
  return `${clientId}${KEY_SEPARATOR}${canonicalUrl}`;
}

function keyBelongsToClient(key: string, clientId: string): boolean {
  return key.startsWith(`${clientId}${KEY_SEPARATOR}`);
}

function getClientGeneration(clientId: string): number {
  return clientGenerations.get(clientId) ?? 0;
}

function isGenerationCurrent(
  clientId: string,
  startGlobal: number,
  startClient: number,
): boolean {
  return globalGeneration === startGlobal && getClientGeneration(clientId) === startClient;
}

function normalizeFailureReason(value: unknown): RemoteAnimatedImageFailureReason {
  if (typeof value === "string" && KNOWN_FAILURE_REASONS.has(value as RemoteAnimatedImageFailureReason)) {
    return value as RemoteAnimatedImageFailureReason;
  }
  return "unavailable";
}

function isValidMimeType(value: unknown): value is RemoteAnimatedImageMimeType {
  return value === "image/gif" || value === "image/webp";
}

function trackLiveEntry(entry: BlobEntry): void {
  let set = liveEntriesByClient.get(entry.clientId);
  if (!set) {
    set = new Set();
    liveEntriesByClient.set(entry.clientId, set);
  }
  set.add(entry);
}

function revokeEntry(entry: BlobEntry): void {
  if (entry.revoked) return;
  entry.revoked = true;
  entry.evicted = true;
  entry.blob = null;
  const set = liveEntriesByClient.get(entry.clientId);
  if (set) {
    set.delete(entry);
    if (set.size === 0) liveEntriesByClient.delete(entry.clientId);
  }
  URL.revokeObjectURL(entry.objectUrl);
}

function releaseEntryRef(entry: BlobEntry): void {
  entry.refCount = Math.max(0, entry.refCount - 1);
  if (entry.refCount === 0 && (entry.evicted || !entry.cached)) {
    revokeEntry(entry);
  }
}

function deletePreviewAlias(key: string): void {
  const aliased = previewAliases.get(key);
  if (!aliased) return;
  previewAliases.delete(key);
  releaseEntryRef(aliased);
}

function createHandle(entry: BlobEntry, isPreviewAlias = false): RemoteAnimatedImageHandle {
  entry.refCount += 1;
  let released = false;
  return {
    objectUrl: entry.objectUrl,
    mimeType: entry.mimeType,
    isPreviewAlias,
    readBytes: async () => {
      if (released || entry.revoked || !entry.blob) {
        throw new Error("Remote image handle is no longer active");
      }
      return new Uint8Array(await entry.blob.arrayBuffer());
    },
    release: () => {
      if (released) return;
      released = true;
      releaseEntryRef(entry);
    },
  };
}

function evictPositiveKey(key: string, entry: BlobEntry): void {
  positiveCache.delete(key);
  cachedBytes = Math.max(0, cachedBytes - entry.bytes);
  entry.evicted = true;
  if (entry.refCount === 0) {
    revokeEntry(entry);
  }
}

function writePositiveCache(key: string, entry: BlobEntry): void {
  const existing = positiveCache.get(key);
  if (existing) {
    evictPositiveKey(key, existing);
  }
  while (
    positiveCache.size >= MAX_CACHED_PREVIEWS
    || (cachedBytes + entry.bytes > MAX_CACHED_BYTES && positiveCache.size > 0)
  ) {
    const oldest = positiveCache.entries().next();
    if (oldest.done) break;
    const [oldestKey, oldestEntry] = oldest.value;
    evictPositiveKey(oldestKey, oldestEntry);
  }
  entry.cached = true;
  positiveCache.set(key, entry);
  cachedBytes += entry.bytes;
}

function readNegativeCache(key: string): NegativeCacheEntry | null {
  const entry = negativeCache.get(key);
  if (!entry) return null;
  if (Date.now() >= entry.expiresAt) {
    negativeCache.delete(key);
    return null;
  }
  return entry;
}

function writeNegativeCache(key: string, reason: RemoteAnimatedImageFailureReason): void {
  if (reason === "queue_full" || reason === "cleared") return;
  negativeCache.delete(key);
  while (negativeCache.size >= MAX_NEGATIVE_ENTRIES) {
    const oldest = negativeCache.keys().next();
    if (oldest.done) break;
    negativeCache.delete(oldest.value);
  }
  negativeCache.set(key, {
    reason,
    expiresAt: Date.now() + NEGATIVE_TTL_MS,
  });
}

function settleWaitersFailure(
  waiters: readonly Waiter[],
  reason: RemoteAnimatedImageFailureReason,
  retryable: boolean,
): void {
  for (const waiter of waiters) {
    if (waiter.isCancelled()) {
      waiter.reject(new PreviewCancelledError());
    } else {
      waiter.resolve({ ok: false, reason, retryable });
    }
  }
}

function dequeueNextJob(): QueuedPreviewJob | undefined {
  if (highPriorityQueue.length > 0) return highPriorityQueue.shift();
  return normalPriorityQueue.shift();
}

function pumpQueue(): void {
  while (
    activeRequests < MAX_CONCURRENT_PREVIEW_REQUESTS
    && (highPriorityQueue.length > 0 || normalPriorityQueue.length > 0)
  ) {
    const next = dequeueNextJob();
    if (!next) break;
    if (next.cancelled()) {
      next.cancel();
      continue;
    }
    activeRequests += 1;
    try {
      next.run();
    } catch {
      activeRequests = Math.max(0, activeRequests - 1);
    }
  }
}

function drainQueueForClient(queue: QueuedPreviewJob[], clientId?: string): void {
  if (clientId === undefined) {
    const removed = queue.splice(0, queue.length);
    for (const job of removed) {
      job.onCleared();
    }
    return;
  }
  let writeIndex = 0;
  const removed: QueuedPreviewJob[] = [];
  for (let readIndex = 0; readIndex < queue.length; readIndex += 1) {
    const job = queue[readIndex]!;
    if (job.clientId === clientId) {
      removed.push(job);
    } else {
      queue[writeIndex] = job;
      writeIndex += 1;
    }
  }
  queue.length = writeIndex;
  for (const job of removed) {
    job.onCleared();
  }
}

function buildBlobResource(
  bytes: Uint8Array,
  mimeType: RemoteAnimatedImageMimeType,
): { blob: Blob; objectUrl: string } | null {
  try {
    // Reuse ArrayBuffer backing directly when safe; copy only for SharedArrayBuffer (TS 5.9 BlobPart).
    const blobPart: Uint8Array<ArrayBuffer> = bytes.buffer instanceof ArrayBuffer
      ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      : new Uint8Array(bytes);
    const blob = new Blob([blobPart], { type: mimeType });
    return {
      blob,
      objectUrl: URL.createObjectURL(blob),
    };
  } catch {
    return null;
  }
}

function completeInFlightSuccess(
  clientId: string,
  key: string,
  waiters: readonly Waiter[],
  bytes: Uint8Array,
  mimeType: RemoteAnimatedImageMimeType,
): void {
  const activeWaiters: Waiter[] = [];
  const cancelledWaiters: Waiter[] = [];
  for (const waiter of waiters) {
    if (waiter.isCancelled()) cancelledWaiters.push(waiter);
    else activeWaiters.push(waiter);
  }

  const cacheable = bytes.byteLength <= MAX_CACHEABLE_ENTRY_BYTES;
  if (activeWaiters.length === 0 && !cacheable) {
    for (const waiter of cancelledWaiters) {
      waiter.reject(new PreviewCancelledError());
    }
    return;
  }

  const blobResource = buildBlobResource(bytes, mimeType);
  if (!blobResource) {
    settleWaitersFailure(waiters, "unavailable", true);
    return;
  }

  const entry: BlobEntry = {
    clientId,
    sourceKey: key,
    blob: blobResource.blob,
    objectUrl: blobResource.objectUrl,
    mimeType,
    bytes: bytes.byteLength,
    expiresAt: Date.now() + POSITIVE_TTL_MS,
    refCount: 0,
    evicted: false,
    revoked: false,
    cached: false,
  };
  trackLiveEntry(entry);
  deletePreviewAlias(key);
  if (cacheable) {
    writePositiveCache(key, entry);
  }

  // Retain one handle per active waiter before invoking any resolve callback so
  // an early release in one waiter cannot revoke an uncached entry out from under another.
  const handles = activeWaiters.map(() => createHandle(entry));
  for (let index = 0; index < activeWaiters.length; index += 1) {
    activeWaiters[index]!.resolve({ ok: true, handle: handles[index]! });
  }
  for (const waiter of cancelledWaiters) {
    waiter.reject(new PreviewCancelledError());
  }
}

function handleIpcOutcome(
  clientId: string,
  key: string,
  entry: InFlightEntry,
  rawResult: RemoteAnimatedImageResult | null,
): void {
  const isCurrentAttempt = inFlight.get(key) === entry;
  if (isCurrentAttempt) {
    inFlight.delete(key);
  }
  allInFlight.delete(entry);
  const waiters = entry.waiters.splice(0, entry.waiters.length);
  if (!isGenerationCurrent(clientId, entry.startGlobal, entry.startClient)) {
    settleWaitersFailure(waiters, "cleared", true);
    return;
  }

  if (!rawResult || typeof rawResult !== "object") {
    settleWaitersFailure(waiters, "unavailable", true);
    return;
  }

  if (rawResult.ok === true) {
    const { bytes, mimeType } = rawResult;
    if (
      bytes instanceof Uint8Array
      && bytes.byteLength > 0
      && bytes.byteLength <= MAX_REMOTE_ANIMATED_IMAGE_BYTES
      && isValidMimeType(mimeType)
    ) {
      negativeCache.delete(key);
      completeInFlightSuccess(clientId, key, waiters, bytes, mimeType);
      return;
    }
    settleWaitersFailure(waiters, "unavailable", true);
    return;
  }

  if (rawResult.ok === false) {
    const reason = normalizeFailureReason(rawResult.reason);
    const retryable = Boolean(rawResult.retryable);
    if (isCurrentAttempt && !retryable && reason !== "queue_full" && reason !== "cleared") {
      writeNegativeCache(key, reason);
    }
    settleWaitersFailure(waiters, reason, retryable);
    return;
  }

  settleWaitersFailure(waiters, "unavailable", true);
}

function retainDirectCachedEntry(
  key: string,
): RemoteAnimatedImageHandle | null {
  const entry = positiveCache.get(key);
  if (!entry) return null;
  if (entry.revoked || Date.now() >= entry.expiresAt) {
    evictPositiveKey(key, entry);
    return null;
  }
  positiveCache.delete(key);
  positiveCache.set(key, entry);
  return createHandle(entry, false);
}

export function retainCachedRemoteAnimatedImage(
  clientId: string,
  rawUrl: string,
  options?: { allowPreviewAlias?: boolean },
): RemoteAnimatedImageHandle | null {
  const canonicalUrl = normalizeProxyableRemoteAnimatedImageUrl(rawUrl);
  if (!canonicalUrl) return null;
  const key = buildCacheKey(clientId, canonicalUrl);
  const direct = retainDirectCachedEntry(key);
  if (direct) return direct;
  if (options?.allowPreviewAlias === false) return null;

  const aliased = previewAliases.get(key);
  if (!aliased) return null;
  if (aliased.revoked || Date.now() >= aliased.expiresAt) {
    deletePreviewAlias(key);
    return null;
  }
  previewAliases.delete(key);
  previewAliases.set(key, aliased);
  return createHandle(aliased, true);
}

export function aliasCachedRemoteAnimatedImagePreview(
  clientId: string,
  rawPreviewUrl: string,
  rawTargetUrl: string,
): boolean {
  if (!clientId) return false;
  const canonicalPreview = normalizeProxyableRemoteAnimatedImageUrl(rawPreviewUrl);
  const canonicalTarget = normalizeProxyableRemoteAnimatedImageUrl(rawTargetUrl);
  if (!canonicalPreview || !canonicalTarget || canonicalPreview === canonicalTarget) {
    return false;
  }

  const targetKey = buildCacheKey(clientId, canonicalTarget);
  const existingDirect = positiveCache.get(targetKey);
  if (existingDirect && !existingDirect.revoked && Date.now() < existingDirect.expiresAt) {
    return true;
  }

  const sourceKey = buildCacheKey(clientId, canonicalPreview);
  let source = positiveCache.get(sourceKey);
  if (source && (source.revoked || Date.now() >= source.expiresAt)) {
    evictPositiveKey(sourceKey, source);
    source = undefined;
  }
  if (!source) {
    const liveEntries = liveEntriesByClient.get(clientId);
    if (liveEntries) {
      const now = Date.now();
      for (const candidate of liveEntries) {
        if (candidate.sourceKey === sourceKey && !candidate.revoked && now < candidate.expiresAt) {
          source = candidate;
          break;
        }
      }
    }
  }
  if (!source) return false;

  const existingAlias = previewAliases.get(targetKey);
  if (existingAlias === source) {
    previewAliases.delete(targetKey);
    previewAliases.set(targetKey, source);
    return true;
  }
  if (existingAlias) {
    deletePreviewAlias(targetKey);
  }
  while (previewAliases.size >= MAX_PREVIEW_ALIASES) {
    const oldest = previewAliases.keys().next();
    if (oldest.done) break;
    deletePreviewAlias(oldest.value);
  }
  source.refCount += 1;
  previewAliases.set(targetKey, source);
  return true;
}

export function loadRemoteAnimatedImageForClient(
  clientId: string,
  rawUrl: string,
  options: LoadRemoteAnimatedImageForClientOptions = {},
): Promise<RemoteAnimatedImageLoadResult> {
  const canonicalUrl = normalizeProxyableRemoteAnimatedImageUrl(rawUrl);
  if (!canonicalUrl) {
    return Promise.resolve({ ok: false, reason: "invalid_url", retryable: false });
  }

  const isCancelled = options.isCancelled ?? (() => false);
  if (isCancelled()) {
    return Promise.reject(new PreviewCancelledError());
  }

  const cached = retainCachedRemoteAnimatedImage(clientId, canonicalUrl, {
    allowPreviewAlias: false,
  });
  if (cached) {
    return Promise.resolve({ ok: true, handle: cached });
  }

  const bypassNegativeCache = options.bypassNegativeCache === true;
  const key = buildCacheKey(clientId, canonicalUrl);
  if (bypassNegativeCache) {
    negativeCache.delete(key);
  } else {
    const negative = readNegativeCache(key);
    if (negative) {
      return Promise.resolve({ ok: false, reason: negative.reason, retryable: false });
    }
  }

  const loader = options.loader ?? getRemoteAnimatedImageLoader();
  if (!loader) {
    return Promise.resolve({ ok: false, reason: "unavailable", retryable: true });
  }

  const existing = inFlight.get(key);
  if (
    existing
    && (!bypassNegativeCache || existing.bypassNegativeCache)
    && isGenerationCurrent(clientId, existing.startGlobal, existing.startClient)
  ) {
    return new Promise<RemoteAnimatedImageLoadResult>((resolve, reject) => {
      existing.waiters.push({ isCancelled, resolve, reject });
    });
  }

  const enqueueGlobal = globalGeneration;
  const enqueueClient = getClientGeneration(clientId);
  const priority = options.priority ?? "normal";

  return new Promise<RemoteAnimatedImageLoadResult>((resolve, reject) => {
    const waiter: Waiter = { isCancelled, resolve, reject };
    const releaseSlot = (slotGeneration: number) => {
      if (slotGeneration === queueGeneration) {
        activeRequests = Math.max(0, activeRequests - 1);
        pumpQueue();
      }
    };

    const start = () => {
      const slotGeneration = queueGeneration;
      if (!isGenerationCurrent(clientId, enqueueGlobal, enqueueClient)) {
        releaseSlot(slotGeneration);
        settleWaitersFailure([waiter], "cleared", true);
        return;
      }
      if (isCancelled()) {
        releaseSlot(slotGeneration);
        reject(new PreviewCancelledError());
        return;
      }
      const cachedNow = retainCachedRemoteAnimatedImage(clientId, canonicalUrl, {
        allowPreviewAlias: false,
      });
      if (cachedNow) {
        releaseSlot(slotGeneration);
        resolve({ ok: true, handle: cachedNow });
        return;
      }
      if (bypassNegativeCache) {
        negativeCache.delete(key);
      } else {
        const negativeNow = readNegativeCache(key);
        if (negativeNow) {
          releaseSlot(slotGeneration);
          resolve({ ok: false, reason: negativeNow.reason, retryable: false });
          return;
        }
      }
      const existingNow = inFlight.get(key);
      if (
        existingNow
        && (!bypassNegativeCache || existingNow.bypassNegativeCache)
        && isGenerationCurrent(clientId, existingNow.startGlobal, existingNow.startClient)
      ) {
        releaseSlot(slotGeneration);
        existingNow.waiters.push(waiter);
        return;
      }

      const inFlightEntry: InFlightEntry = {
        clientId,
        startGlobal: enqueueGlobal,
        startClient: enqueueClient,
        bypassNegativeCache,
        waiters: [waiter],
      };
      inFlight.set(key, inFlightEntry);
      allInFlight.add(inFlightEntry);

      const ipcOptions: LoadRemoteAnimatedImageOptions | undefined = bypassNegativeCache
        ? { bypassNegativeCache: true }
        : undefined;

      void Promise.resolve()
        .then(() => (ipcOptions ? loader(canonicalUrl, ipcOptions) : loader(canonicalUrl)))
        .then(
          (result) => {
            handleIpcOutcome(clientId, key, inFlightEntry, result);
          },
          () => {
            handleIpcOutcome(clientId, key, inFlightEntry, null);
          },
        )
        .finally(() => {
          releaseSlot(slotGeneration);
        });
    };

    const job: QueuedPreviewJob = {
      clientId,
      cancelled: isCancelled,
      run: start,
      cancel: () => reject(new PreviewCancelledError()),
      onCleared: () => settleWaitersFailure([waiter], "cleared", true),
    };

    if (priority === "high") {
      highPriorityQueue.push(job);
    } else {
      normalPriorityQueue.push(job);
    }
    pumpQueue();
  });
}

export function approveRemoteAnimatedImageForSession(clientId: string, rawUrl: string): void {
  if (!clientId) return;
  const canonicalUrl = normalizeProxyableRemoteAnimatedImageUrl(rawUrl);
  if (!canonicalUrl) return;
  const key = buildCacheKey(clientId, canonicalUrl);
  if (sessionApprovedUrls.has(key)) return;
  while (sessionApprovedUrls.size >= MAX_SESSION_APPROVED_URLS) {
    const oldest = sessionApprovedUrls.values().next();
    if (oldest.done) break;
    sessionApprovedUrls.delete(oldest.value);
  }
  sessionApprovedUrls.add(key);
}

export function isRemoteAnimatedImageSessionApproved(clientId: string, rawUrl: string): boolean {
  if (!clientId) return false;
  const canonicalUrl = normalizeProxyableRemoteAnimatedImageUrl(rawUrl);
  if (!canonicalUrl) return false;
  return sessionApprovedUrls.has(buildCacheKey(clientId, canonicalUrl));
}

export function clearRemoteAnimatedImageCache(clientId?: string): void {
  if (clientId === undefined) {
    globalGeneration += 1;
    clientGenerations.clear();
    queueGeneration += 1;
    activeRequests = 0;

    drainQueueForClient(highPriorityQueue);
    drainQueueForClient(normalPriorityQueue);

    for (const entry of Array.from(allInFlight)) {
      const waiters = entry.waiters.splice(0, entry.waiters.length);
      settleWaitersFailure(waiters, "cleared", true);
    }
    inFlight.clear();
    allInFlight.clear();

    positiveCache.clear();
    previewAliases.clear();
    cachedBytes = 0;
    negativeCache.clear();
    sessionApprovedUrls.clear();

    const allSets = Array.from(liveEntriesByClient.values());
    for (const set of allSets) {
      for (const entry of Array.from(set)) {
        revokeEntry(entry);
      }
    }
    liveEntriesByClient.clear();
    return;
  }

  clientGenerations.set(clientId, getClientGeneration(clientId) + 1);

  drainQueueForClient(highPriorityQueue, clientId);
  drainQueueForClient(normalPriorityQueue, clientId);

  for (const key of Array.from(inFlight.keys())) {
    if (keyBelongsToClient(key, clientId)) {
      inFlight.delete(key);
    }
  }
  for (const entry of Array.from(allInFlight)) {
    if (entry.clientId !== clientId) continue;
    allInFlight.delete(entry);
    const waiters = entry.waiters.splice(0, entry.waiters.length);
    settleWaitersFailure(waiters, "cleared", true);
  }

  for (const [key, entry] of Array.from(positiveCache.entries())) {
    if (!keyBelongsToClient(key, clientId)) continue;
    positiveCache.delete(key);
    cachedBytes = Math.max(0, cachedBytes - entry.bytes);
    entry.evicted = true;
  }

  for (const key of Array.from(previewAliases.keys())) {
    if (keyBelongsToClient(key, clientId)) {
      deletePreviewAlias(key);
    }
  }

  for (const key of Array.from(negativeCache.keys())) {
    if (keyBelongsToClient(key, clientId)) {
      negativeCache.delete(key);
    }
  }

  for (const key of Array.from(sessionApprovedUrls.values())) {
    if (keyBelongsToClient(key, clientId)) {
      sessionApprovedUrls.delete(key);
    }
  }

  const clientEntries = liveEntriesByClient.get(clientId);
  if (clientEntries) {
    for (const entry of Array.from(clientEntries)) {
      revokeEntry(entry);
    }
    liveEntriesByClient.delete(clientId);
  }
}

export function clearProxiedGifPreviewCacheForTest(): void {
  clearRemoteAnimatedImageCache();
}
