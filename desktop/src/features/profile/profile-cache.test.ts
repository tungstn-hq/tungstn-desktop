import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UserProfile } from "@/generated/bindings";
import {
  ProfileCache,
  extractMatrixServerName,
  extractOwnServerName,
} from "./profile-cache";

const profile = (user = "@a:example.org", styled = true): UserProfile => ({
  user_id: user,
  display_name: "A",
  avatar_url: null,
  profile_bio: null,
  profile_status: null,
  username_style: styled
    ? { version: 1, font: "bangers", paint: { kind: "default" } }
    : null,
  username_style_state: styled ? "valid" : "absent",
  banner_url: null,
  member_card_background: null,
  member_card_background_state: "absent",
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

let caches: ProfileCache[];
const cacheWith = (
  read: (client: string, user: string) => Promise<UserProfile>,
  random: () => number = () => 0,
) => {
  const cache = new ProfileCache(read, Date.now, random);
  caches.push(cache);
  return cache;
};

beforeEach(() => {
  vi.useFakeTimers();
  caches = [];
});

afterEach(() => {
  caches.forEach((cache) => cache.reset());
  vi.useRealTimers();
});

describe("server name helpers", () => {
  it("extracts Matrix server names including ports, IPv6 literals, and uppercase hosts", () => {
    expect(extractMatrixServerName("@alice:Matrix.ORG")).toBe("matrix.org");
    expect(extractMatrixServerName("@alice:matrix.org:8448")).toBe("matrix.org:8448");
    expect(extractMatrixServerName("@alice:[::1]:8448")).toBe("[::1]:8448");
    expect(extractMatrixServerName("@alice:[2001:DB8::1]:8448")).toBe("[2001:db8::1]:8448");
    expect(extractMatrixServerName("not-a-matrix-id")).toBeNull();
    expect(extractMatrixServerName("@:missing-localpart")).toBeNull();
  });

  it("extracts own server names from both native client IDs and full Matrix user IDs", () => {
    expect(extractOwnServerName("bimmy@matrix.tungstn.io")).toBe("matrix.tungstn.io");
    expect(extractOwnServerName("alice@matrix.org%3A8448")).toBe("matrix.org:8448");
    expect(extractOwnServerName("alice@%5B%3A%3A1%5D%3A8448")).toBe("[::1]:8448");
    expect(extractOwnServerName("@alice:Matrix.ORG")).toBe("matrix.org");
    expect(extractOwnServerName("@alice:[::1]:8448")).toBe("[::1]:8448");
    expect(extractOwnServerName("account")).toBeNull();
    expect(extractOwnServerName("client-1")).toBeNull();
  });
});

describe("profile request coordinator", () => {
  it("shares visible rows and explicit popovers and refreshes only observed visible users", async () => {
    const read = vi.fn(async () => profile());
    const cache = cacheWith(read);
    const stop = cache.observe("account", "@a:example.org");
    const first = cache.request("account", "@a:example.org");
    expect(cache.request("account", "@a:example.org", { explicit: true })).toBe(first);
    await vi.advanceTimersByTimeAsync(1);
    await first;
    expect(read).toHaveBeenCalledTimes(1);
    cache.setVisible(false);
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    expect(read).toHaveBeenCalledTimes(1);
    cache.setVisible(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(2);
    stop();
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("caps global concurrency at 4 across domains, initial burst, and subsequent starts per account", async () => {
    const pending = Array.from({ length: 10 }, () => deferred<UserProfile>());
    let index = 0;
    const read = vi.fn(() => pending[index++]!.promise);
    const cache = cacheWith(read);
    for (let i = 0; i < 10; i++) {
      void cache.request("account", `@${i}:domain-${i % 3}.org`).catch(() => {});
    }
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(2000);
    expect(read).toHaveBeenCalledTimes(4);
    pending[0]!.resolve(profile());
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(5);
    pending.slice(1, 5).forEach((item) => item.resolve(profile()));
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(8);
    pending.slice(5, 8).forEach((item) => item.resolve(profile()));
    await vi.advanceTimersByTimeAsync(499);
    expect(read).toHaveBeenCalledTimes(9);
    await vi.advanceTimersByTimeAsync(500);
    expect(read).toHaveBeenCalledTimes(10);
  });

  it("caps per-remote-domain passive concurrency at 2 when healthy and 1 when degraded", async () => {
    const pending = Array.from({ length: 6 }, () => deferred<UserProfile>());
    let index = 0;
    const read = vi.fn(() => pending[index++]!.promise);
    const cache = cacheWith(read);

    for (let i = 0; i < 4; i++) {
      void cache.request("me@home.org", `@u${i}:remote.org`).catch(() => {});
    }
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(2);

    // One upstream failure drops remote.org's passive cap from 2 to 1 (without tripping breaker yet).
    pending[0]!.reject({ kind: "MatrixApi", httpStatusCode: 502 });
    await vi.advanceTimersByTimeAsync(1);
    // pending[1] is still running, so activePassive == 1 == degraded cap; u2 must wait.
    expect(read).toHaveBeenCalledTimes(2);

    pending[1]!.reject({ kind: "MatrixApi", httpStatusCode: 404 });
    await vi.advanceTimersByTimeAsync(1);
    // Now activePassive == 0, domain.failures == 1 -> only 1 more request starts (u2, not u3).
    expect(read).toHaveBeenCalledTimes(3);

    pending[2]!.resolve(profile("@u2:remote.org"));
    await vi.advanceTimersByTimeAsync(1);
    // Success heals domain.failures -> 0, so u3 runs cleanly.
    expect(read).toHaveBeenCalledTimes(4);
  });

  it("bounds the queue, prioritizes explicit reads, and drops departed names", async () => {
    const read = vi.fn((_client: string, _user: string) => new Promise<UserProfile>(() => {}));
    const cache = cacheWith(read);
    const failures: unknown[] = [];
    for (let i = 0; i < 140; i++) {
      void cache.request("account", `@${i}:example.org`).catch((error) => failures.push(error));
    }
    void cache.request("account", "@explicit:example.org", { explicit: true }).catch(() => {});
    await vi.advanceTimersByTimeAsync(1);
    expect(failures.length).toBe(13);
    expect(read.mock.calls[0]).toEqual(["account", "@explicit:example.org"]);
    const leave = cache.observe("other", "@gone:example.org");
    void cache.request("other", "@gone:example.org").catch(() => {});
    leave();
    await vi.advanceTimersByTimeAsync(1);
    expect(read.mock.calls.some(([, user]) => user === "@gone:example.org")).toBe(false);
  });

  it("does not let old GETs undo saves or enter a replacement generation", async () => {
    const old = deferred<UserProfile>();
    const read = vi.fn(() => old.promise);
    const cache = cacheWith(read);
    const first = cache.request("account", "@a:example.org");
    await vi.advanceTimersByTimeAsync(1);
    cache.acceptStyle("account", profile(), null);
    old.resolve(profile());
    await first;
    expect(cache.snapshot("account", "@a:example.org")?.username_style).toBeNull();
    const second = deferred<UserProfile>();
    read.mockImplementation(() => second.promise);
    const replacement = cache.request("account", "@a:example.org", { force: true });
    const rejection = expect(replacement).rejects.toThrow("workspace changed");
    await vi.advanceTimersByTimeAsync(1);
    cache.reset();
    second.resolve(profile());
    await rejection;
    expect(cache.snapshot("account", "@a:example.org")).toBeNull();
  });

  it("clears deletion and denial, retains transient results only up to 30 minutes", async () => {
    const read = vi.fn(async () => profile());
    const cache = cacheWith(read);
    cache.observe("account", "@a:example.org");
    await vi.advanceTimersByTimeAsync(1);
    read.mockRejectedValue(new Error("offline"));
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    expect(cache.snapshot("account", "@a:example.org")?.username_style).not.toBeNull();
    await vi.advanceTimersByTimeAsync(25 * 60_000);
    expect(cache.snapshot("account", "@a:example.org")?.username_style).toBeNull();
    cache.seed("account", profile());
    read.mockRejectedValue({ httpStatusCode: 403 });
    const denied = cache.request("account", "@a:example.org", { force: true }).catch(() => {});
    await vi.advanceTimersByTimeAsync(1);
    await denied;
    expect(cache.snapshot("account", "@a:example.org")?.username_style).toBeNull();
  });

  it("keeps the LRU bounded and protects edited entries", () => {
    const cache = cacheWith(vi.fn());
    const pinned = profile("@pinned:example.org");
    cache.seed("account", pinned);
    cache.observe("account", pinned.user_id, true);
    for (let i = 0; i < 2200; i++) cache.seed("account", profile(`@${i}:example.org`));
    expect(cache.snapshot("account", pinned.user_id)).toEqual(pinned);
    expect(cache.snapshot("account", "@0:example.org")).toBeNull();
    expect(cache.snapshot("another-account", pinned.user_id)).toBeNull();
  });

  it("honors a longer server cooldown, pauses sibling passive traffic, and refuses forced reads", async () => {
    const read = vi.fn(async (_client: string, user: string) => profile(user));
    const cache = cacheWith(read);
    cache.observe("account", "@a:example.org");
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(1);

    read.mockRejectedValueOnce({ httpStatusCode: 429, retryAfterMs: 10 * 60_000 });
    const failed = cache.request("account", "@a:example.org", { force: true }).catch(() => {});
    await vi.advanceTimersByTimeAsync(1);
    await failed;
    expect(read).toHaveBeenCalledTimes(2);

    // Sibling passive traffic on the rate-limited account pauses cleanly.
    cache.observe("account", "@sibling:other.org");
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    expect(read.mock.calls.some(([, user]) => user === "@sibling:other.org")).toBe(false);
    await expect(cache.request("account", "@a:example.org", { force: true })).rejects.toThrow("cooling down");
    expect(read).toHaveBeenCalledTimes(2);

    // Once the 10-minute Retry-After expires, both resume.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(read).toHaveBeenCalledTimes(4);
    expect(read.mock.calls.some(([, user]) => user === "@sibling:other.org")).toBe(true);
  });

  it("backs off exponentially with positive jitter, caps upstream passive retries at 4, and still expires stale styles", async () => {
    // Use random = 0.5 -> +10% positive jitter (1.1x multiplier)
    const read = vi.fn(async () => {
      throw { kind: "MatrixApi", httpStatusCode: 502 };
    });
    const cache = cacheWith(read, () => 0.5);

    // Own homeserver so domain breaker does not interfere with per-user schedule.
    cache.observe("me@home.org", "@a:home.org");
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(1); // t=0: failure 1 -> 60s * 1.1 = 66s

    await vi.advanceTimersByTimeAsync(65_999);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(2); // t=66s: failure 2 -> 5m * 1.1 = 330s

    await vi.advanceTimersByTimeAsync(329_999);
    expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(3); // t=396s: failure 3 -> 15m * 1.1 = 990s

    await vi.advanceTimersByTimeAsync(989_999);
    expect(read).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(4); // t=1386s: failure 4 -> 30m * 1.1 = 1980s

    await vi.advanceTimersByTimeAsync(1_979_999);
    expect(read).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(5); // failure 5 -> passiveExhausted = true

    // No further passive retries even hours later.
    await vi.advanceTimersByTimeAsync(5 * 60 * 60_000);
    expect(read).toHaveBeenCalledTimes(5);

    // Verify stale username_style still expires even when passiveExhausted is true.
    cache.seed("me@home.org", profile("@b:home.org", true));
    cache.observe("me@home.org", "@b:home.org");
    read.mockRejectedValue({ kind: "InvalidArguments", httpStatusCode: 400 });
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    // 400 sets passiveExhausted immediately, while style is still within 30m.
    expect(cache.snapshot("me@home.org", "@b:home.org")?.username_style).not.toBeNull();
    await vi.advanceTimersByTimeAsync(25 * 60_000);
    expect(cache.snapshot("me@home.org", "@b:home.org")?.username_style).toBeNull();
  });

  it("applies 30m cooldown and 2-failure passive cap on 403/404 without tripping the remote domain circuit breaker", async () => {
    const read = vi.fn(async (_client: string, user: string) => {
      if (user === "@missing:remote.org") {
        throw { kind: "MatrixApi", httpStatusCode: 404, matrixErrorCode: "M_NOT_FOUND" };
      }
      return profile(user);
    });
    const cache = cacheWith(read, () => 0);

    cache.observe("me@home.org", "@missing:remote.org");
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(29 * 60_000);
    expect(read).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(read).toHaveBeenCalledTimes(2); // 2nd consecutive 404 -> passiveExhausted

    await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);
    expect(read).toHaveBeenCalledTimes(2);

    // Another user on the same remote domain is unaffected (circuit breaker did NOT trip).
    cache.observe("me@home.org", "@present:remote.org");
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledWith("me@home.org", "@present:remote.org");
    expect(cache.snapshot("me@home.org", "@present:remote.org")?.display_name).toBe("A");
  });

  it("opens the remote domain circuit breaker at 2 upstream failures, protects the queue, runs a single half-open probe, and heals on success", async () => {
    let remoteDead = true;
    const read = vi.fn(async (_client: string, user: string) => {
      if (user.endsWith(":dead.org") && remoteDead) {
        throw { kind: "MatrixApi", httpStatusCode: 502 };
      }
      return profile(user);
    });
    const cache = cacheWith(read, () => 0);

    // Observe 20 users on dead.org and 2 users on good.org.
    for (let i = 0; i < 20; i++) {
      cache.observe("me@home.org", `@u${i}:dead.org`);
    }
    await vi.advanceTimersByTimeAsync(1);
    // Healthy per-domain cap starts 2 concurrent requests; both fail with 502 -> breaker opens at threshold 2.
    const deadCallsAfterTrip = read.mock.calls.filter(([, u]) => u.endsWith(":dead.org")).length;
    expect(deadCallsAfterTrip).toBe(2);

    // Good domain users are NOT queued behind dead.org or blocked.
    cache.observe("me@home.org", "@ok1:good.org");
    cache.observe("me@home.org", "@ok2:good.org");
    await vi.advanceTimersByTimeAsync(1);
    expect(cache.snapshot("me@home.org", "@ok1:good.org")?.display_name).toBe("A");
    expect(cache.snapshot("me@home.org", "@ok2:good.org")?.display_name).toBe("A");

    // While blocked (1m), zero additional requests go to dead.org.
    await vi.advanceTimersByTimeAsync(59_000);
    expect(read.mock.calls.filter(([, u]) => u.endsWith(":dead.org")).length).toBe(2);

    // At 1m, EXACTLY ONE half-open probe fires for dead.org.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(read.mock.calls.filter(([, u]) => u.endsWith(":dead.org")).length).toBe(3);

    // Probe failed -> escalates to 5m backoff; still zero calls at +4m59s.
    await vi.advanceTimersByTimeAsync(4 * 60_000 + 59_000);
    expect(read.mock.calls.filter(([, u]) => u.endsWith(":dead.org")).length).toBe(3);

    // Remote server recovers -> next half-open probe succeeds and heals domain for remaining users!
    remoteDead = false;
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(cache.snapshot("me@home.org", "@u19:dead.org")?.display_name).toBe("A");
  });

  it("exempts the account's own homeserver from the remote circuit breaker", async () => {
    const read = vi.fn(async (_client: string, user: string) => {
      if (user === "@u0:home.org" || user === "@u1:home.org") {
        throw { kind: "Network" };
      }
      return profile(user);
    });
    const cache = cacheWith(read, () => 0);

    cache.observe("me@home.org", "@u0:home.org");
    cache.observe("me@home.org", "@u1:home.org");
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(2);

    // Even after 2 upstream failures on own server, another own-server user dispatches immediately.
    cache.observe("me@home.org", "@u2:home.org");
    await vi.advanceTimersByTimeAsync(1);
    expect(cache.snapshot("me@home.org", "@u2:home.org")?.display_name).toBe("A");
  });

  it("grants explicit requests +2 concurrency headroom, bypasses passive/domain backoff, heals on explicit success, and enforces 10s non-forced anti-spam", async () => {
    const passivePending = Array.from({ length: 4 }, () => deferred<UserProfile>());
    const explicitPending = Array.from({ length: 3 }, () => deferred<UserProfile>());
    let passiveIndex = 0;
    let explicitIndex = 0;
    const read = vi.fn((_client: string, user: string) => {
      if (user.startsWith("@exp")) {
        return explicitPending[explicitIndex++]!.promise;
      }
      return passivePending[passiveIndex++]!.promise;
    });
    const cache = cacheWith(read, () => 0);

    // Fill all 4 passive slots across 2 domains.
    for (let i = 0; i < 4; i++) {
      void cache.request("me@home.org", `@p${i}:d${i % 2}.org`).catch(() => {});
    }
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(4);

    // 2 explicit requests get +2 headroom (active = 6), 3rd waits.
    void cache.request("me@home.org", "@exp0:other.org", { explicit: true }).catch(() => {});
    void cache.request("me@home.org", "@exp1:other.org", { explicit: true }).catch(() => {});
    void cache.request("me@home.org", "@exp2:other.org", { explicit: true }).catch(() => {});
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(6);

    explicitPending[0]!.resolve(profile("@exp0:other.org"));
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(7);

    // Clean up pending and test explicit bypass + 10s guard + force override + domain heal.
    passivePending.forEach((d) => d.resolve(profile()));
    explicitPending.slice(1).forEach((d) => d.resolve(profile()));
    await vi.advanceTimersByTimeAsync(1);

    let failBroken = true;
    read.mockImplementation(async (_client: string, user: string) => {
      if (failBroken) throw { kind: "MatrixApi", httpStatusCode: 503 };
      return profile(user);
    });
    // Use a fresh account with full token bucket so both passive probes run immediately and trip broken.org.
    cache.observe("me2@home.org", "@b0:broken.org");
    cache.observe("me2@home.org", "@b1:broken.org");
    await vi.advanceTimersByTimeAsync(1);
    const brokenCallsBeforeExplicit = read.mock.calls.filter(
      ([client, user]) => client === "me2@home.org" && user.endsWith(":broken.org"),
    ).length;
    expect(brokenCallsBeforeExplicit).toBe(2);

    // Explicit read bypasses domain.blockedUntil, then fails -> triggers 10s explicit anti-spam guard.
    await expect(
      cache.request("me2@home.org", "@b2:broken.org", { explicit: true }),
    ).rejects.toMatchObject({ httpStatusCode: 503 });

    // Non-forced explicit retry within 10s is blocked by anti-spam guard.
    await expect(
      cache.request("me2@home.org", "@b2:broken.org", { explicit: true }),
    ).rejects.toThrow("cooling down");

    // Forced explicit retry bypasses the 10s anti-spam guard and heals the domain on success!
    failBroken = false;
    const healed = await cache.request("me2@home.org", "@b2:broken.org", { explicit: true, force: true });
    expect(healed.display_name).toBe("A");

    // Passive traffic for broken.org is now unblocked (runs after token refill, well before 60s breaker).
    cache.observe("me2@home.org", "@b3:broken.org");
    await vi.advanceTimersByTimeAsync(500);
    expect(cache.snapshot("me2@home.org", "@b3:broken.org")?.display_name).toBe("A");
  });

  it("selectively resets only upstream failures and domain breakers on notifyOnline()", async () => {
    const responses = new Map<string, () => Promise<UserProfile>>();
    responses.set("@up:remote.org", async () => { throw { kind: "Network" }; });
    responses.set("@up2:remote.org", async () => { throw { kind: "Network" }; });
    responses.set("@denied:other.org", async () => { throw { kind: "MatrixApi", httpStatusCode: 404 }; });
    responses.set("@bad:other.org", async () => { throw { kind: "InvalidArguments", httpStatusCode: 400 }; });
    responses.set("@limited:third.org", async () => {
      throw { kind: "MatrixApi", httpStatusCode: 429, retryAfterMs: 10 * 60_000 };
    });

    const read = vi.fn((_client: string, user: string) => responses.get(user)!());
    const cache = cacheWith(read, () => 0);

    // Account A: upstream + denied + non_retryable. Account B: rate_limit (isolated budget).
    cache.observe("a@home.org", "@up:remote.org");
    cache.observe("a@home.org", "@up2:remote.org");
    cache.observe("a@home.org", "@denied:other.org");
    cache.observe("a@home.org", "@bad:other.org");
    cache.observe("b@home.org", "@limited:third.org");
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(5);

    // Switch all to succeed if called again.
    for (const user of responses.keys()) {
      responses.set(user, async () => profile(user));
    }

    cache.notifyOnline();
    await vi.advanceTimersByTimeAsync(1_000);

    // Upstream entries + remote.org breaker recovered immediately.
    expect(cache.snapshot("a@home.org", "@up:remote.org")?.display_name).toBe("A");
    expect(cache.snapshot("a@home.org", "@up2:remote.org")?.display_name).toBe("A");
    // Denied, non-retryable, and rate-limited entries were NOT retried by notifyOnline().
    expect(cache.snapshot("a@home.org", "@denied:other.org")).toBeNull();
    expect(cache.snapshot("a@home.org", "@bad:other.org")).toBeNull();
    expect(cache.snapshot("b@home.org", "@limited:third.org")).toBeNull();
    expect(read).toHaveBeenCalledTimes(7);
  });

  it("handles port and IPv6 remote domains independently in the circuit breaker", async () => {
    const read = vi.fn(async (_client: string, user: string) => {
      if (user.endsWith(":[::1]:8448")) throw { kind: "MatrixApi", httpStatusCode: 504 };
      return profile(user);
    });
    const cache = cacheWith(read, () => 0);

    cache.observe("me@home.org", "@u0:[::1]:8448");
    cache.observe("me@home.org", "@u1:[::1]:8448");
    cache.observe("me@home.org", "@u2:[::1]:8448");
    cache.observe("me@home.org", "@u0:matrix.org:8448");
    await vi.advanceTimersByTimeAsync(1);

    expect(read.mock.calls.filter(([, u]) => u.endsWith(":[::1]:8448")).length).toBe(2);
    expect(cache.snapshot("me@home.org", "@u0:matrix.org:8448")?.display_name).toBe("A");
  });

  it("prevents a 130-user dead remote domain from flooding the queue or starving healthy domains", async () => {
    const pendingDead: Array<{ reject: (error: unknown) => void }> = [];
    const read = vi.fn((_client: string, user: string) => {
      if (user.endsWith(":dead.org")) {
        return new Promise<UserProfile>((_resolve, reject) => {
          pendingDead.push({ reject });
        });
      }
      return Promise.resolve(profile(user));
    });
    const cache = cacheWith(read, () => 0);

    for (let i = 0; i < 128; i++) {
      cache.observe("me@home.org", `@u${i}:dead.org`);
    }
    await vi.advanceTimersByTimeAsync(1);
    expect(pendingDead).toHaveLength(2);

    // Observe 2 more dead-domain users while the first 2 are in flight, then trip the breaker.
    cache.observe("me@home.org", "@u128:dead.org");
    cache.observe("me@home.org", "@u129:dead.org");
    await vi.advanceTimersByTimeAsync(1);
    for (const req of pendingDead) {
      req.reject({ kind: "MatrixApi", httpStatusCode: 502 });
    }
    await vi.advanceTimersByTimeAsync(1);

    // Direct passive request on an already-open domain breaker is immediately rejected.
    await expect(cache.request("me@home.org", "@u130:dead.org")).rejects.toThrow("cooling down");

    // Healthy remote and own-homeserver users still resolve promptly without queue starvation.
    cache.observe("me@home.org", "@healthy1:good.org");
    cache.observe("me@home.org", "@own1:home.org");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(cache.snapshot("me@home.org", "@healthy1:good.org")?.display_name).toBe("A");
    expect(cache.snapshot("me@home.org", "@own1:home.org")?.display_name).toBe("A");
  });

  it("preserves full concurrency for healthy domains mounted in the same batch as 130 dead-domain users", async () => {
    const pendingDead: Array<{ reject: (error: unknown) => void }> = [];
    const startedHealthy: string[] = [];
    const read = vi.fn((_client: string, user: string) => {
      if (user.endsWith(":dead.org")) {
        return new Promise<UserProfile>((_resolve, reject) => {
          pendingDead.push({ reject });
        });
      }
      startedHealthy.push(user);
      return new Promise<UserProfile>(() => {});
    });
    const cache = cacheWith(read, () => 0);

    for (let i = 0; i < 130; i++) {
      cache.observe("me@home.org", `@u${i}:dead.org`);
    }
    for (let i = 0; i < 4; i++) {
      cache.observe("me@home.org", `@ok${i}:good${i}.org`);
    }
    await vi.advanceTimersByTimeAsync(1);
    expect(pendingDead).toHaveLength(2);

    for (const req of pendingDead) {
      req.reject({ kind: "MatrixApi", httpStatusCode: 502 });
    }
    await vi.advanceTimersByTimeAsync(2_000);
    expect(startedHealthy).toHaveLength(4);
  });

  it("does not let an upstream failure prematurely exhaust the denied retry budget", async () => {
    const responses: Array<() => Promise<UserProfile>> = [
      async () => { throw { kind: "MatrixApi", httpStatusCode: 502 }; },
      async () => { throw { kind: "MatrixApi", httpStatusCode: 404 }; },
      async () => profile("@a:home.org"),
    ];
    const read = vi.fn(() => responses.shift()!());
    const cache = cacheWith(read, () => 0);
    const stop = cache.observe("me@home.org", "@a:home.org");
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(read).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(read).toHaveBeenCalledTimes(3);
    expect(cache.snapshot("me@home.org", "@a:home.org")?.display_name).toBe("A");
    stop();
  });

  it("does not let 429 rate limits consume the upstream passive retry budget", async () => {
    const responses: Array<() => Promise<UserProfile>> = [
      async () => { throw { kind: "MatrixApi", httpStatusCode: 429, retryAfterMs: 60_000 }; },
      async () => { throw { kind: "MatrixApi", httpStatusCode: 429, retryAfterMs: 60_000 }; },
      async () => { throw { kind: "MatrixApi", httpStatusCode: 429, retryAfterMs: 60_000 }; },
      async () => { throw { kind: "MatrixApi", httpStatusCode: 429, retryAfterMs: 60_000 }; },
      async () => { throw { kind: "MatrixApi", httpStatusCode: 502 }; },
      async () => profile("@b:home.org"),
    ];
    const read = vi.fn(() => responses.shift()!());
    const cache = cacheWith(read, () => 0);
    const stop = cache.observe("me@home.org", "@b:home.org");
    await vi.advanceTimersByTimeAsync(1);
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(60_000);
    }
    expect(read).toHaveBeenCalledTimes(5);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(read).toHaveBeenCalledTimes(6);
    expect(cache.snapshot("me@home.org", "@b:home.org")?.display_name).toBe("A");
    stop();
  });
});
