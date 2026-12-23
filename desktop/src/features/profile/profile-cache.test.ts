import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UserProfile } from "@/generated/bindings";
import { ProfileCache } from "./profile-cache";

const profile = (user = "@a:example.org", styled = true): UserProfile => ({ user_id: user, display_name: "A", avatar_url: null, profile_bio: null, profile_status: null, username_style: styled ? { version: 1, font: "bangers", paint: { kind: "default" } } : null, username_style_state: styled ? "valid" : "absent", banner_url: null, member_card_background: null, member_card_background_state: "absent" });
function deferred<T>() { let resolve!: (value: T) => void; let reject!: (reason: unknown) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
let caches: ProfileCache[];
const cacheWith = (read: (client: string, user: string) => Promise<UserProfile>) => { const cache = new ProfileCache(read); caches.push(cache); return cache; };
beforeEach(() => { vi.useFakeTimers(); caches = []; });
afterEach(() => { caches.forEach((cache) => cache.reset()); vi.useRealTimers(); });

describe("profile request coordinator", () => {
  it("shares visible rows and explicit popovers and refreshes only observed visible users", async () => {
    const read = vi.fn(async () => profile()); const cache = cacheWith(read);
    const stop = cache.observe("account", "@a:example.org");
    const first = cache.request("account", "@a:example.org");
    expect(cache.request("account", "@a:example.org", { explicit: true })).toBe(first);
    await vi.advanceTimersByTimeAsync(1); await first;
    expect(read).toHaveBeenCalledTimes(1);
    cache.setVisible(false); await vi.advanceTimersByTimeAsync(6 * 60_000);
    expect(read).toHaveBeenCalledTimes(1);
    cache.setVisible(true); await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(2);
    stop(); await vi.advanceTimersByTimeAsync(6 * 60_000);
    expect(read).toHaveBeenCalledTimes(2);
  });
  it("caps concurrency, initial burst, and subsequent starts per account", async () => {
    const pending = Array.from({ length: 10 }, () => deferred<UserProfile>());
    let index = 0; const read = vi.fn(() => pending[index++]!.promise); const cache = cacheWith(read);
    for (let i = 0; i < 10; i++) void cache.request("account", `@${i}:example.org`).catch(() => {});
    await vi.advanceTimersByTimeAsync(1); expect(read).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(2000); expect(read).toHaveBeenCalledTimes(4);
    pending[0]!.resolve(profile()); await vi.advanceTimersByTimeAsync(1); expect(read).toHaveBeenCalledTimes(5);
    pending.slice(1, 5).forEach((item) => item.resolve(profile())); await vi.advanceTimersByTimeAsync(1); expect(read).toHaveBeenCalledTimes(8);
    pending.slice(5, 8).forEach((item) => item.resolve(profile())); await vi.advanceTimersByTimeAsync(499); expect(read).toHaveBeenCalledTimes(9);
    await vi.advanceTimersByTimeAsync(500); expect(read).toHaveBeenCalledTimes(10);
  });
  it("bounds the queue, prioritizes explicit reads, and drops departed names", async () => {
    const read = vi.fn((_client: string, _user: string) => new Promise<UserProfile>(() => {})); const cache = cacheWith(read);
    const failures: unknown[] = [];
    for (let i = 0; i < 140; i++) void cache.request("account", `@${i}:example.org`).catch((error) => failures.push(error));
    void cache.request("account", "@explicit:example.org", { explicit: true }).catch(() => {});
    await vi.advanceTimersByTimeAsync(1);
    expect(failures.length).toBe(13); expect(read.mock.calls[0]).toEqual(["account", "@explicit:example.org"]);
    const leave = cache.observe("other", "@gone:example.org");
    void cache.request("other", "@gone:example.org").catch(() => {}); leave();
    await vi.advanceTimersByTimeAsync(1);
    expect(read.mock.calls.some(([, user]) => user === "@gone:example.org")).toBe(false);
  });
  it("does not let old GETs undo saves or enter a replacement generation", async () => {
    const old = deferred<UserProfile>(); const read = vi.fn(() => old.promise); const cache = cacheWith(read);
    const first = cache.request("account", "@a:example.org"); await vi.advanceTimersByTimeAsync(1);
    cache.acceptStyle("account", profile(), null); old.resolve(profile()); await first;
    expect(cache.snapshot("account", "@a:example.org")?.username_style).toBeNull();
    const second = deferred<UserProfile>(); read.mockImplementation(() => second.promise);
    const replacement = cache.request("account", "@a:example.org", { force: true });
    const rejection = expect(replacement).rejects.toThrow("workspace changed"); await vi.advanceTimersByTimeAsync(1);
    cache.reset(); second.resolve(profile()); await rejection;
    expect(cache.snapshot("account", "@a:example.org")).toBeNull();
  });
  it("clears deletion and denial, retains transient results only up to 30 minutes", async () => {
    const read = vi.fn(async () => profile()); const cache = cacheWith(read);
    cache.observe("account", "@a:example.org"); await vi.advanceTimersByTimeAsync(1);
    read.mockRejectedValue(new Error("offline")); await vi.advanceTimersByTimeAsync(6 * 60_000);
    expect(cache.snapshot("account", "@a:example.org")?.username_style).not.toBeNull();
    await vi.advanceTimersByTimeAsync(25 * 60_000);
    expect(cache.snapshot("account", "@a:example.org")?.username_style).toBeNull();
    cache.seed("account", profile()); read.mockRejectedValue({ httpStatusCode: 403 });
    const denied = cache.request("account", "@a:example.org", { force: true }).catch(() => {});
    await vi.advanceTimersByTimeAsync(1); await denied;
    expect(cache.snapshot("account", "@a:example.org")?.username_style).toBeNull();
  });
  it("keeps the LRU bounded and protects edited entries", () => {
    const cache = cacheWith(vi.fn()); const pinned = profile("@pinned:example.org");
    cache.seed("account", pinned); cache.observe("account", pinned.user_id, true);
    for (let i = 0; i < 2200; i++) cache.seed("account", profile(`@${i}:example.org`));
    expect(cache.snapshot("account", pinned.user_id)).toEqual(pinned);
    expect(cache.snapshot("account", "@0:example.org")).toBeNull();
    expect(cache.snapshot("another-account", pinned.user_id)).toBeNull();
  });
  it("honors a longer server cooldown and refuses an unconfirmed forced read", async () => {
    const read = vi.fn(async () => profile()); const cache = cacheWith(read);
    cache.observe("account", "@a:example.org"); await vi.advanceTimersByTimeAsync(1);
    read.mockRejectedValue({ httpStatusCode: 429, retryAfterMs: 10 * 60_000 });
    const failed = cache.request("account", "@a:example.org", { force: true }).catch(() => {});
    await vi.advanceTimersByTimeAsync(1); await failed;
    expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    await expect(cache.request("account", "@a:example.org", { force: true })).rejects.toThrow("cooling down");
    expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(read).toHaveBeenCalledTimes(3);
  });
});
