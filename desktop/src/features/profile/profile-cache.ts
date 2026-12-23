import type { UserProfile, UsernameStyle } from "@/generated/bindings";
import * as profileBridge from "@/core/bridge/profile";
import { registerActiveWorkspaceResetter } from "@/stores/active-workspace-reset-registry";

const FRESH_MS = 5 * 60_000;
const STALE_MS = 30 * 60_000;
const COOLDOWN_MS = 60_000;
const EXPLICIT_FRESH_MS = 30_000;
const EXPLICIT_RETRY_GUARD_MS = 10_000;
const MAX_ENTRIES = 2_000;
const MAX_QUEUE = 128;
const MAX_DOMAINS = 512;
const MAX_PASSIVE_ACTIVE = 4;
const MAX_EXPLICIT_ACTIVE = 6;
const MAX_DOMAIN_PASSIVE_HEALTHY = 2;
const MAX_DOMAIN_PASSIVE_DEGRADED = 1;
const MAX_DOMAIN_PASSIVE_QUEUED = 4;
const DOMAIN_FAILURE_THRESHOLD = 2;
const UPSTREAM_PASSIVE_RETRY_CAP = 4;
const UPSTREAM_BACKOFF_MS = [60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000] as const;
const DENIED_BACKOFF_MS = 30 * 60_000;
const DOMAIN_BACKOFF_MS = [60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000, 60 * 60_000] as const;
const JITTER_FACTOR = 0.2;

type FailureKind = "rate_limit" | "denied" | "non_retryable" | "upstream";

interface ErrorDetails {
  httpStatusCode?: number | null;
  retryAfterMs?: number | null;
  matrixErrorCode?: string | null;
  kind?: string | null;
}

interface Pending {
  explicit: boolean;
  revision: number;
  running: boolean;
  promise: Promise<UserProfile>;
  resolve: (profile: UserProfile) => void;
  reject: (error: unknown) => void;
}

interface Entry {
  client: string;
  user: string;
  profile: UserProfile | null;
  success: number;
  attempted: number;
  rateLimitedUntil: number;
  passiveRetryAt: number;
  explicitRetryAt: number;
  consecutiveFailures: number;
  lastFailureKind: FailureKind | null;
  passiveExhausted: boolean;
  revision: number;
  observed: number;
  pins: number;
  listeners: Set<() => void>;
  pending: Pending | null;
}

interface Budget {
  tokens: number;
  time: number;
  active: number;
  pausedUntil: number;
}

interface DomainState {
  failures: number;
  blockedUntil: number;
  probeInFlight: boolean;
  activePassive: number;
}

export function extractMatrixServerName(userId: string): string | null {
  if (!userId.startsWith("@")) return null;
  const colon = userId.indexOf(":");
  if (colon <= 1 || colon >= userId.length - 1) return null;
  return userId.slice(colon + 1).toLowerCase();
}

export function extractOwnServerName(clientId: string): string | null {
  if (clientId.startsWith("@")) {
    return extractMatrixServerName(clientId);
  }
  const at = clientId.lastIndexOf("@");
  if (at <= 0 || at >= clientId.length - 1) return null;
  const rawServer = clientId.slice(at + 1);
  let decoded = rawServer;
  try {
    decoded = decodeURIComponent(rawServer);
  } catch {
    decoded = rawServer;
  }
  const normalized = decoded.trim().toLowerCase();
  return normalized.length > 0 ? normalized : null;
}

function classifyProfileError(error: unknown): {
  kind: FailureKind;
  retryAfterMs: number | null;
} {
  const details = (typeof error === "object" && error !== null ? error : null) as ErrorDetails | null;
  const httpStatusCode = typeof details?.httpStatusCode === "number" ? details.httpStatusCode : null;
  const retryAfterMs =
    typeof details?.retryAfterMs === "number"
    && Number.isFinite(details.retryAfterMs)
    && details.retryAfterMs > 0
      ? details.retryAfterMs
      : null;
  const matrixErrorCode = typeof details?.matrixErrorCode === "string" ? details.matrixErrorCode : null;
  const errorKind = typeof details?.kind === "string" ? details.kind : null;

  if (
    httpStatusCode === 429
    || matrixErrorCode === "M_LIMIT_EXCEEDED"
    || retryAfterMs !== null
  ) {
    return { kind: "rate_limit", retryAfterMs };
  }
  if (
    httpStatusCode === 403
    || httpStatusCode === 404
    || matrixErrorCode === "M_NOT_FOUND"
    || matrixErrorCode === "M_FORBIDDEN"
    || matrixErrorCode === "M_USER_DEACTIVATED"
  ) {
    return { kind: "denied", retryAfterMs: null };
  }
  if (
    errorKind === "ClientNotFound"
    || errorKind === "SessionInvalidated"
    || errorKind === "InvalidArguments"
    || httpStatusCode === 400
    || httpStatusCode === 401
  ) {
    return { kind: "non_retryable", retryAfterMs: null };
  }
  return { kind: "upstream", retryAfterMs: null };
}

function clearEntryFailureState(entry: Entry): void {
  entry.consecutiveFailures = 0;
  entry.passiveRetryAt = 0;
  entry.passiveExhausted = false;
  entry.explicitRetryAt = 0;
  entry.lastFailureKind = null;
  entry.rateLimitedUntil = 0;
}

/** A bounded presentation cache, owned by the active workspace generation. */
export class ProfileCache {
  private entries = new Map<string, Entry>();
  private budgets = new Map<string, Budget>();
  private domains = new Map<string, DomainState>();
  private queue: Entry[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private explicitMicrotaskQueued = false;
  private visible = true;
  private generation = 0;
  private generationListeners = new Set<() => void>();

  constructor(
    private readonly read: (client: string, user: string) => Promise<UserProfile> = (
      client,
      user,
    ) => profileBridge.getUserProfile(client, user),
    private readonly now = Date.now,
    private readonly random = Math.random,
  ) {}

  getGeneration = () => this.generation;
  subscribeGeneration = (listener: () => void) => {
    this.generationListeners.add(listener);
    return () => { this.generationListeners.delete(listener); };
  };

  private key(client: string, user: string): string {
    return JSON.stringify([client, user]);
  }

  private domainKey(client: string, server: string): string {
    return JSON.stringify([client, server]);
  }

  private isRemoteDomain(client: string, targetServer: string | null): targetServer is string {
    if (!targetServer) return false;
    const ownServer = extractOwnServerName(client);
    return ownServer === null || targetServer !== ownServer;
  }

  private withJitter(baseDelayMs: number): number {
    const sample = Math.min(1, Math.max(0, this.random()));
    return Math.round(baseDelayMs * (1 + JITTER_FACTOR * sample));
  }

  private peekDomain(client: string, server: string): DomainState | undefined {
    return this.domains.get(this.domainKey(client, server));
  }

  private domain(client: string, server: string): DomainState {
    const key = this.domainKey(client, server);
    let state = this.domains.get(key);
    if (state) {
      this.domains.delete(key);
      this.domains.set(key, state);
      return state;
    }
    if (this.domains.size >= MAX_DOMAINS) {
      const victim = [...this.domains].find(
        ([, value]) => value.activePassive === 0 && !value.probeInFlight,
      );
      if (victim) {
        this.domains.delete(victim[0]);
      } else {
        const oldest = this.domains.keys().next().value;
        if (oldest !== undefined) this.domains.delete(oldest);
      }
    }
    state = { failures: 0, blockedUntil: 0, probeInFlight: false, activePassive: 0 };
    this.domains.set(key, state);
    return state;
  }

  private resetDomainOnSuccess(client: string, server: string | null): void {
    if (!this.isRemoteDomain(client, server)) return;
    const existing = this.peekDomain(client, server);
    if (!existing) return;
    existing.failures = 0;
    existing.blockedUntil = 0;
  }

  private entry(client: string, user: string): Entry | undefined {
    const key = this.key(client, user);
    let entry = this.entries.get(key);
    if (entry) {
      this.entries.delete(key);
      this.entries.set(key, entry);
      return entry;
    }
    if (this.entries.size >= MAX_ENTRIES) {
      const victim = [...this.entries].find(
        ([, value]) => !value.observed && !value.pins && !value.pending && !value.listeners.size,
      );
      if (!victim) return undefined;
      this.entries.delete(victim[0]);
    }
    entry = {
      client,
      user,
      profile: null,
      success: -Infinity,
      attempted: -Infinity,
      rateLimitedUntil: 0,
      passiveRetryAt: 0,
      explicitRetryAt: 0,
      consecutiveFailures: 0,
      lastFailureKind: null,
      passiveExhausted: false,
      revision: 0,
      observed: 0,
      pins: 0,
      listeners: new Set(),
      pending: null,
    };
    this.entries.set(key, entry);
    return entry;
  }

  snapshot = (client: string, user: string): UserProfile | null =>
    this.entries.get(this.key(client, user))?.profile ?? null;

  subscribe(client: string, user: string, listener: () => void) {
    const entry = this.entry(client, user);
    entry?.listeners.add(listener);
    return () => { entry?.listeners.delete(listener); };
  }

  observe(client: string, user: string, pin = false) {
    const entry = this.entry(client, user);
    if (!entry) return () => {};
    if (pin) entry.pins++;
    else entry.observed++;
    this.schedule(0);
    return () => {
      if (pin) entry.pins--;
      else entry.observed--;
      if (!entry.observed && entry.pending && !entry.pending.explicit && !entry.pending.running) {
        this.cancelQueued(entry);
      }
      this.schedule(0);
    };
  }

  private emit(entry: Entry): void {
    entry.listeners.forEach((listener) => listener());
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    this.schedule(0);
  }

  notifyOnline(): void {
    for (const [key, domain] of [...this.domains.entries()]) {
      domain.failures = 0;
      domain.blockedUntil = 0;
      if (domain.activePassive === 0 && !domain.probeInFlight) {
        this.domains.delete(key);
      }
    }
    for (const entry of this.entries.values()) {
      if (entry.lastFailureKind === "upstream") {
        entry.passiveRetryAt = 0;
        entry.passiveExhausted = false;
        entry.explicitRetryAt = 0;
        entry.consecutiveFailures = 0;
      }
    }
    this.schedule(0);
  }

  private cancelQueued(entry: Entry): void {
    this.queue = this.queue.filter((item) => item !== entry);
    entry.pending?.reject(new Error("Profile request no longer observed"));
    entry.pending = null;
  }

  private cooldownFallback(entry: Entry, allowCached: boolean): Promise<UserProfile> {
    if (allowCached && entry.profile) {
      return Promise.resolve(entry.profile);
    }
    return Promise.reject(new Error("Profile lookup is cooling down"));
  }

  request(
    client: string,
    user: string,
    options: { explicit?: boolean; force?: boolean } = {},
  ): Promise<UserProfile> {
    return this.requestInternal(client, user, options, true);
  }

  private requestInternal(
    client: string,
    user: string,
    options: { explicit?: boolean; force?: boolean },
    shouldSchedule: boolean,
  ): Promise<UserProfile> {
    const entry = this.entry(client, user);
    if (!entry) return Promise.reject(new Error("Profile cache is busy"));

    const explicit = options.explicit ?? false;
    const force = options.force ?? false;
    const isExplicit = explicit || force;

    if (entry.pending) {
      if (isExplicit && !entry.pending.explicit) {
        entry.pending.explicit = true;
        if (shouldSchedule) this.scheduleExplicitDispatch();
      }
      if (force && entry.pending.revision !== entry.revision) {
        return entry.pending.promise.then(() => this.request(client, user, options));
      }
      return entry.pending.promise;
    }

    const now = this.now();
    if (!force && entry.profile) {
      const freshWindowPassed = explicit
        ? now - entry.attempted < EXPLICIT_FRESH_MS
        : now - entry.success < FRESH_MS;
      if (freshWindowPassed) {
        return Promise.resolve(entry.profile);
      }
    }

    // 429 Retry-After is honored by ALL callers (passive, explicit, and force).
    if (now < entry.rateLimitedUntil) {
      return this.cooldownFallback(entry, !force);
    }

    if (!isExplicit) {
      if (entry.passiveExhausted || now < entry.passiveRetryAt) {
        return this.cooldownFallback(entry, true);
      }
      const targetServer = extractMatrixServerName(entry.user);
      if (this.isRemoteDomain(entry.client, targetServer)) {
        const domain = this.peekDomain(entry.client, targetServer);
        if (domain) {
          if (now < domain.blockedUntil) {
            return this.cooldownFallback(entry, true);
          }
          if (
            domain.failures >= DOMAIN_FAILURE_THRESHOLD
            && (
              domain.probeInFlight
              || this.countQueuedPassiveForDomain(entry.client, targetServer) > 0
            )
          ) {
            return this.cooldownFallback(entry, true);
          }
        }
      }
    } else if (!force && now < entry.explicitRetryAt) {
      return this.cooldownFallback(entry, true);
    }

    if (this.queue.length >= MAX_QUEUE) {
      const victim = isExplicit
        ? this.queue.findLast((item) => !item.pending?.explicit)
        : undefined;
      if (victim) this.cancelQueued(victim);
      else return Promise.reject(new Error("Profile queue is full"));
    }

    let resolve!: Pending["resolve"];
    let reject!: Pending["reject"];
    const promise = new Promise<UserProfile>((yes, no) => {
      resolve = yes;
      reject = no;
    });
    // Background cancellation is expected even if its only subscriber has unmounted.
    void promise.catch(() => {});
    entry.pending = {
      explicit: isExplicit,
      revision: entry.revision,
      running: false,
      promise,
      resolve,
      reject,
    };
    this.queue.push(entry);
    if (shouldSchedule) {
      if (isExplicit) this.scheduleExplicitDispatch();
      this.schedule(0);
    }
    return promise;
  }

  seed(client: string, profile: UserProfile): void {
    const entry = this.entry(client, profile.user_id);
    if (!entry) return;
    entry.revision++;
    entry.profile = profile;
    entry.success = this.now();
    clearEntryFailureState(entry);
    this.emit(entry);
    this.schedule(0);
  }

  acceptStyle(client: string, profile: UserProfile, style: UsernameStyle | null): void {
    this.seed(client, {
      ...profile,
      username_style: style,
      username_style_state: style ? "valid" : "absent",
    });
  }

  private schedule(delay: number): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.tick(), Math.min(2_147_483_647, Math.max(0, delay)));
  }

  private scheduleExplicitDispatch(): void {
    if (this.explicitMicrotaskQueued) return;
    this.explicitMicrotaskQueued = true;
    const generation = this.generation;
    queueMicrotask(() => {
      this.explicitMicrotaskQueued = false;
      if (generation !== this.generation) return;
      const next = this.dispatchQueued(this.now(), true);
      if (Number.isFinite(next) && this.timer === undefined) {
        this.schedule(Math.max(1, next));
      }
    });
  }

  private budget(client: string, now: number): Budget {
    let budget = this.budgets.get(client);
    if (!budget) {
      budget = { tokens: MAX_PASSIVE_ACTIVE, active: 0, time: now, pausedUntil: 0 };
      this.budgets.set(client, budget);
    }
    budget.tokens = Math.min(
      MAX_PASSIVE_ACTIVE,
      budget.tokens + Math.max(0, now - budget.time) / 500,
    );
    budget.time = now;
    return budget;
  }

  private countQueuedPassiveForDomain(client: string, server: string): number {
    let count = 0;
    for (const item of this.queue) {
      if (
        item.client === client
        && !item.pending?.explicit
        && extractMatrixServerName(item.user) === server
      ) {
        count++;
      }
    }
    return count;
  }

  private pruneQueuedPassiveForDomain(client: string, server: string): void {
    const kept: Entry[] = [];
    const pruned: Entry[] = [];
    for (const item of this.queue) {
      if (
        item.client === client
        && item.pending
        && !item.pending.explicit
        && !item.pending.running
        && extractMatrixServerName(item.user) === server
      ) {
        pruned.push(item);
      } else {
        kept.push(item);
      }
    }
    this.queue = kept;
    for (const item of pruned) {
      item.pending?.reject(new Error("Profile domain circuit breaker open"));
      item.pending = null;
    }
  }

  private tick(): void {
    this.timer = undefined;
    const now = this.now();
    let next = Infinity;

    if (this.visible) {
      for (const entry of [...this.entries.values()]) {
        if (!entry.observed) continue;

        if (entry.profile?.username_style) {
          const staleAt = entry.success + STALE_MS;
          if (now >= staleAt) {
            entry.profile = { ...entry.profile, username_style: null };
            this.emit(entry);
          } else {
            next = Math.min(next, staleAt - now);
          }
        }

        if (entry.pending || entry.passiveExhausted) continue;

        const budget = this.budgets.get(entry.client);
        const targetServer = extractMatrixServerName(entry.user);
        const isRemote = this.isRemoteDomain(entry.client, targetServer);
        const domain = isRemote ? this.peekDomain(entry.client, targetServer) : undefined;

        let due = Math.max(
          entry.success + FRESH_MS,
          entry.rateLimitedUntil,
          entry.passiveRetryAt,
        );
        if (budget && budget.pausedUntil > due) {
          due = budget.pausedUntil;
        }
        if (domain && domain.blockedUntil > due) {
          due = domain.blockedUntil;
        }

        if (now < due) {
          next = Math.min(next, due - now);
          continue;
        }

        if (isRemote) {
          const queuedForDomain = this.countQueuedPassiveForDomain(entry.client, targetServer);
          if (domain && domain.failures >= DOMAIN_FAILURE_THRESHOLD) {
            if (domain.probeInFlight || queuedForDomain > 0) {
              continue;
            }
          } else if (queuedForDomain >= MAX_DOMAIN_PASSIVE_QUEUED) {
            continue;
          }
        }

        // Queue overflow is reconsidered on the next visibility change, not a busy loop.
        if (this.queue.length < MAX_QUEUE) {
          void this.requestInternal(entry.client, entry.user, {}, false).catch(() => {});
        }
      }
    }

    next = Math.min(next, this.dispatchQueued(now, false));
    if (Number.isFinite(next)) {
      this.schedule(Math.max(1, next));
    }
  }

  private dispatchQueued(now: number, explicitOnly: boolean): number {
    let next = Infinity;
    this.queue.sort((a, b) => Number(b.pending?.explicit) - Number(a.pending?.explicit));

    for (const entry of [...this.queue]) {
      const pending = entry.pending;
      if (!pending) {
        this.queue = this.queue.filter((item) => item !== entry);
        continue;
      }

      const isExplicit = pending.explicit;
      if (explicitOnly && !isExplicit) continue;
      if (!this.visible && !isExplicit) continue;

      const budget = this.budget(entry.client, now);

      if (now < entry.rateLimitedUntil) {
        next = Math.min(next, entry.rateLimitedUntil - now);
        continue;
      }
      if (!isExplicit && now < budget.pausedUntil) {
        next = Math.min(next, budget.pausedUntil - now);
        continue;
      }

      const activeLimit = isExplicit ? MAX_EXPLICIT_ACTIVE : MAX_PASSIVE_ACTIVE;
      if (budget.active >= activeLimit) continue;

      const targetServer = extractMatrixServerName(entry.user);
      const isRemote = this.isRemoteDomain(entry.client, targetServer);
      let domain: DomainState | null = null;
      let isDomainProbe = false;

      if (!isExplicit && isRemote) {
        domain = this.domain(entry.client, targetServer);
        if (now < domain.blockedUntil) {
          next = Math.min(next, domain.blockedUntil - now);
          continue;
        }
        if (domain.failures >= DOMAIN_FAILURE_THRESHOLD) {
          if (domain.probeInFlight || domain.activePassive >= 1) {
            continue;
          }
          isDomainProbe = true;
        } else {
          const domainLimit =
            domain.failures >= 1 ? MAX_DOMAIN_PASSIVE_DEGRADED : MAX_DOMAIN_PASSIVE_HEALTHY;
          if (domain.activePassive >= domainLimit) {
            continue;
          }
        }
      }

      if (!isExplicit && budget.tokens < 1) {
        next = Math.min(next, (1 - budget.tokens) * 500);
        continue;
      }

      budget.tokens = Math.max(0, budget.tokens - 1);
      budget.active++;
      if (domain) {
        domain.activePassive++;
        if (isDomainProbe) {
          domain.probeInFlight = true;
        }
      }
      this.queue = this.queue.filter((item) => item !== entry);
      this.start(entry, budget, domain, isDomainProbe, isRemote ? targetServer : null);
    }

    return next;
  }

  private start(
    entry: Entry,
    budget: Budget,
    passiveDomain: DomainState | null,
    isDomainProbe: boolean,
    remoteServer: string | null,
  ): void {
    const pending = entry.pending!;
    pending.running = true;
    entry.attempted = this.now();
    const generation = this.generation;

    void this.read(entry.client, entry.user)
      .then(
        (profile) => {
          if (generation !== this.generation) throw new Error("Profile workspace changed");
          if (pending.revision === entry.revision) {
            entry.profile = profile;
            entry.success = this.now();
            clearEntryFailureState(entry);
            this.emit(entry);
          }
          this.resetDomainOnSuccess(entry.client, remoteServer);
          return entry.profile ?? profile;
        },
        (error: unknown) => {
          if (generation === this.generation && pending.revision === entry.revision) {
            this.recordFailure(entry, budget, remoteServer, error);
          }
          throw error;
        },
      )
      .then(
        (profile) => {
          this.finish(entry, pending, budget, passiveDomain, isDomainProbe, generation);
          pending.resolve(profile);
        },
        (error: unknown) => {
          this.finish(entry, pending, budget, passiveDomain, isDomainProbe, generation);
          pending.reject(error);
        },
      );
  }

  private recordFailure(
    entry: Entry,
    budget: Budget,
    remoteServer: string | null,
    error: unknown,
  ): void {
    const now = this.now();
    const { kind, retryAfterMs } = classifyProfileError(error);

    if (kind === "rate_limit") {
      const cooldownUntil = now + Math.max(COOLDOWN_MS, retryAfterMs ?? 0);
      entry.rateLimitedUntil = Math.max(entry.rateLimitedUntil, cooldownUntil);
      entry.passiveRetryAt = Math.max(entry.passiveRetryAt, entry.rateLimitedUntil);
      budget.pausedUntil = Math.max(budget.pausedUntil, entry.rateLimitedUntil);
    } else {
      entry.consecutiveFailures =
        entry.lastFailureKind === kind ? entry.consecutiveFailures + 1 : 1;
      entry.lastFailureKind = kind;
      entry.explicitRetryAt = now + EXPLICIT_RETRY_GUARD_MS;

      if (kind === "denied") {
        if (entry.consecutiveFailures === 1) {
          entry.passiveRetryAt = now + this.withJitter(DENIED_BACKOFF_MS);
        } else {
          entry.passiveExhausted = true;
        }
      } else if (kind === "non_retryable") {
        entry.passiveExhausted = true;
      } else {
        if (entry.consecutiveFailures > UPSTREAM_PASSIVE_RETRY_CAP) {
          entry.passiveExhausted = true;
        } else {
          const delayIndex = Math.min(
            entry.consecutiveFailures - 1,
            UPSTREAM_BACKOFF_MS.length - 1,
          );
          entry.passiveRetryAt = now + this.withJitter(UPSTREAM_BACKOFF_MS[delayIndex]!);
        }

        if (remoteServer) {
          const domain = this.domain(entry.client, remoteServer);
          domain.failures += 1;
          if (domain.failures >= DOMAIN_FAILURE_THRESHOLD) {
            const backoffIndex = Math.min(
              domain.failures - DOMAIN_FAILURE_THRESHOLD,
              DOMAIN_BACKOFF_MS.length - 1,
            );
            const blockedUntil = now + this.withJitter(DOMAIN_BACKOFF_MS[backoffIndex]!);
            domain.blockedUntil = Math.max(domain.blockedUntil, blockedUntil);
            this.pruneQueuedPassiveForDomain(entry.client, remoteServer);
          }
        }
      }
    }

    if (entry.profile && (kind === "denied" || now - entry.success >= STALE_MS)) {
      entry.profile = { ...entry.profile, username_style: null };
      this.emit(entry);
    }
  }

  private finish(
    entry: Entry,
    pending: Pending,
    budget: Budget,
    passiveDomain: DomainState | null,
    isDomainProbe: boolean,
    generation: number,
  ): void {
    budget.active = Math.max(0, budget.active - 1);
    if (passiveDomain) {
      passiveDomain.activePassive = Math.max(0, passiveDomain.activePassive - 1);
      if (isDomainProbe) {
        passiveDomain.probeInFlight = false;
      }
    }
    if (entry.pending === pending) entry.pending = null;
    if (generation === this.generation) this.schedule(0);
  }

  reset(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.explicitMicrotaskQueued = false;
    this.generation++;
    for (const entry of this.queue) {
      entry.pending?.reject(new Error("Profile workspace changed"));
    }
    this.queue = [];
    this.entries.clear();
    this.budgets.clear();
    this.domains.clear();
    this.generationListeners.forEach((listener) => listener());
  }
}

export const profileCache = new ProfileCache();
registerActiveWorkspaceResetter("profiles", () => profileCache.reset());
