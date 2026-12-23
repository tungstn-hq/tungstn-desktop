import type { UserProfile, UsernameStyle } from "@/generated/bindings";
import { getUserProfile } from "@/core/bridge/profile";
import { registerActiveWorkspaceResetter } from "@/stores/active-workspace-reset-registry";

const FRESH_MS = 5 * 60_000;
const STALE_MS = 30 * 60_000;
const COOLDOWN_MS = 60_000;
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
  retryAt: number;
  revision: number;
  observed: number;
  pins: number;
  listeners: Set<() => void>;
  pending: Pending | null;
}
interface Budget { tokens: number; time: number; active: number }

/** A bounded presentation cache, owned by the active workspace generation. */
export class ProfileCache {
  private entries = new Map<string, Entry>();
  private budgets = new Map<string, Budget>();
  private queue: Entry[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private visible = true;
  private generation = 0;
  private generationListeners = new Set<() => void>();

  constructor(private readonly read = getUserProfile, private readonly now = Date.now) {}
  getGeneration = () => this.generation;
  subscribeGeneration = (listener: () => void) => {
    this.generationListeners.add(listener);
    return () => { this.generationListeners.delete(listener); };
  };
  private key(client: string, user: string) { return JSON.stringify([client, user]); }
  private entry(client: string, user: string): Entry | undefined {
    const key = this.key(client, user);
    let entry = this.entries.get(key);
    if (entry) {
      this.entries.delete(key);
      this.entries.set(key, entry);
      return entry;
    }
    if (this.entries.size >= 2000) {
      const victim = [...this.entries].find(([, value]) => !value.observed && !value.pins && !value.pending && !value.listeners.size);
      if (!victim) return undefined;
      this.entries.delete(victim[0]);
    }
    entry = { client, user, profile: null, success: -Infinity, attempted: -Infinity, retryAt: 0, revision: 0, observed: 0, pins: 0, listeners: new Set(), pending: null };
    this.entries.set(key, entry);
    return entry;
  }
  snapshot = (client: string, user: string): UserProfile | null => this.entries.get(this.key(client, user))?.profile ?? null;
  subscribe(client: string, user: string, listener: () => void) {
    const entry = this.entry(client, user);
    entry?.listeners.add(listener);
    return () => { entry?.listeners.delete(listener); };
  }
  observe(client: string, user: string, pin = false) {
    const entry = this.entry(client, user);
    if (!entry) return () => {};
    if (pin) entry.pins++; else entry.observed++;
    this.schedule(0);
    return () => {
      if (pin) entry.pins--; else entry.observed--;
      if (!entry.observed && entry.pending && !entry.pending.explicit && !entry.pending.running) this.cancelQueued(entry);
      this.schedule(0);
    };
  }
  private emit(entry: Entry) { entry.listeners.forEach((listener) => listener()); }
  setVisible(visible: boolean) { this.visible = visible; this.schedule(0); }
  private cancelQueued(entry: Entry) {
    this.queue = this.queue.filter((item) => item !== entry);
    entry.pending?.reject(new Error("Profile request no longer observed"));
    entry.pending = null;
  }
  request(client: string, user: string, options: { explicit?: boolean; force?: boolean } = {}): Promise<UserProfile> {
    const entry = this.entry(client, user);
    if (!entry) return Promise.reject(new Error("Profile cache is busy"));
    if (entry.pending) {
      if (options.explicit) entry.pending.explicit = true;
      if (options.force && entry.pending.revision !== entry.revision) {
        return entry.pending.promise.then(() => this.request(client, user, options));
      }
      return entry.pending.promise;
    }
    const now = this.now();
    const age = now - entry.attempted;
    if (!options.force && entry.profile && (options.explicit ? age < 30_000 : now - entry.success < FRESH_MS)) return Promise.resolve(entry.profile);
    if (now < entry.retryAt) return !options.force && entry.profile ? Promise.resolve(entry.profile) : Promise.reject(new Error("Profile lookup is cooling down"));
    if (this.queue.length >= 128) {
      const victim = options.explicit ? this.queue.findLast((item) => !item.pending?.explicit) : undefined;
      if (victim) this.cancelQueued(victim);
      else return Promise.reject(new Error("Profile queue is full"));
    }
    let resolve!: Pending["resolve"];
    let reject!: Pending["reject"];
    const promise = new Promise<UserProfile>((yes, no) => { resolve = yes; reject = no; });
    // Background cancellation is expected even if its only subscriber has unmounted.
    void promise.catch(() => {});
    entry.pending = { explicit: options.explicit ?? false, revision: entry.revision, running: false, promise, resolve, reject };
    this.queue.push(entry);
    this.schedule(0);
    return promise;
  }
  seed(client: string, profile: UserProfile) {
    const entry = this.entry(client, profile.user_id);
    if (!entry) return;
    entry.revision++;
    entry.profile = profile;
    entry.success = this.now();
    entry.retryAt = 0;
    this.emit(entry);
    this.schedule(0);
  }
  acceptStyle(client: string, profile: UserProfile, style: UsernameStyle | null) {
    this.seed(client, { ...profile, username_style: style, username_style_state: style ? "valid" : "absent" });
  }
  private schedule(delay: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.tick(), Math.min(2_147_483_647, Math.max(0, delay)));
  }
  private budget(client: string, now: number) {
    let budget = this.budgets.get(client);
    if (!budget) { budget = { tokens: 4, active: 0, time: now }; this.budgets.set(client, budget); }
    budget.tokens = Math.min(4, budget.tokens + (now - budget.time) / 500);
    budget.time = now;
    return budget;
  }
  private tick() {
    this.timer = undefined;
    const now = this.now();
    let next = Infinity;
    if (this.visible) for (const entry of [...this.entries.values()]) {
      if (!entry.observed) continue;
      if (entry.profile?.username_style && now - entry.success >= STALE_MS) {
        entry.profile = { ...entry.profile, username_style: null };
        this.emit(entry);
      }
      const due = Math.max(entry.success + FRESH_MS, entry.retryAt);
      if (!entry.pending && now >= due) {
        // Queue overflow is reconsidered on the next visibility change, not a busy loop.
        if (this.queue.length < 128) void this.request(entry.client, entry.user).catch(() => {});
      } else if (!entry.pending) next = Math.min(next, due - now);
      if (entry.profile?.username_style) next = Math.min(next, entry.success + STALE_MS - now);
    }
    this.queue.sort((a, b) => Number(b.pending?.explicit) - Number(a.pending?.explicit));
    for (const entry of [...this.queue]) {
      if (!this.visible && !entry.pending?.explicit) continue;
      const budget = this.budget(entry.client, now);
      if (budget.active >= 4) continue;
      if (budget.tokens < 1) { next = Math.min(next, (1 - budget.tokens) * 500); continue; }
      budget.tokens--;
      budget.active++;
      this.queue = this.queue.filter((item) => item !== entry);
      this.start(entry, budget);
    }
    if (Number.isFinite(next)) this.schedule(Math.max(1, next));
  }
  private start(entry: Entry, budget: Budget) {
    const pending = entry.pending!;
    pending.running = true;
    entry.attempted = this.now();
    const generation = this.generation;
    void this.read(entry.client, entry.user).then((profile) => {
      if (generation !== this.generation) throw new Error("Profile workspace changed");
      if (pending.revision === entry.revision) {
        entry.profile = profile;
        entry.success = this.now();
        entry.retryAt = 0;
        this.emit(entry);
      }
      return entry.profile ?? profile;
    }, (error: unknown) => {
      if (generation === this.generation && pending.revision === entry.revision) {
        const details = error as { httpStatusCode?: number; retryAfterMs?: number } | null;
        entry.retryAt = this.now() + Math.max(COOLDOWN_MS, details?.retryAfterMs ?? 0);
        const denied = details?.httpStatusCode === 403 || details?.httpStatusCode === 404;
        if (entry.profile && (denied || this.now() - entry.success >= STALE_MS)) {
          entry.profile = { ...entry.profile, username_style: null };
          this.emit(entry);
        }
      }
      throw error;
    }).then((profile) => { this.finish(entry, pending, budget, generation); pending.resolve(profile); }, (error: unknown) => {
      this.finish(entry, pending, budget, generation);
      pending.reject(error);
    });
  }
  private finish(entry: Entry, pending: Pending, budget: Budget, generation: number) {
    budget.active--;
    if (entry.pending === pending) entry.pending = null;
    if (generation === this.generation) this.schedule(0);
  }
  reset() {
    clearTimeout(this.timer);
    this.generation++;
    for (const entry of this.queue) entry.pending?.reject(new Error("Profile workspace changed"));
    this.queue = [];
    this.entries.clear();
    this.budgets.clear();
    this.generationListeners.forEach((listener) => listener());
  }
}

export const profileCache = new ProfileCache();
registerActiveWorkspaceResetter("profiles", () => profileCache.reset());
