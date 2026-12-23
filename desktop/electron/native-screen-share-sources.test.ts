import { afterEach, describe, expect, it, vi } from "vitest";
import { NativeScreenShareSourceCatalog, resolveMacSourceIdentity, selectionScope, type NativeScreenShareSource } from "./native-screen-share-sources";

const scope = { sessionId: "room-generation-1", attemptId: "picker-1" };
const display = { kind: "display", display_id: 42 } as const;

function selected(reference: string, sessionId = scope.sessionId) {
  return { sessionId, config: { source: { kind: "selected", reference }, codec: "h264" } };
}

function selectedSource(source: NativeScreenShareSource) {
  return { sessionId: scope.sessionId, config: { source, codec: "h264" } };
}

function fixture() {
  const catalog = new NativeScreenShareSourceCatalog();
  const attempt = catalog.begin(1, scope);
  const reference = catalog.replace(1, attempt, [display])[0]!;
  return { catalog, attempt, reference, resolve: (args: unknown, renderer = 1) =>
    catalog.prepareCoreArgs(renderer, "start_room_voice_screen_share", args, "darwin") };
}

describe("native source authority", () => {
  afterEach(() => vi.useRealTimers());

  it("uses the OS display ID, not Electron's screen index", () => {
    expect(resolveMacSourceIdentity("screen:0:0", "42")).toEqual(display);
    expect(resolveMacSourceIdentity("screen:0:0", "0")).toBeNull();
    expect(resolveMacSourceIdentity("screen:0:0", "4294967296")).toBeNull();
  });

  it("binds windows to both a window ID and the enumerated owner PID", () => {
    expect(resolveMacSourceIdentity("window:88:0", "", 765)).toEqual({ kind: "window", window_id: 88, owner_pid: 765 });
    for (const pid of [undefined, 0, -1, 1.5, 0x8000_0000]) {
      expect(resolveMacSourceIdentity("window:88:0", "", pid)).toBeNull();
    }
    for (const id of ["window:0:0", "window:88", "window:-1:0", "window:4294967296:0"]) {
      expect(resolveMacSourceIdentity(id, "", 765)).toBeNull();
    }
  });

  it("resolves only the selected catalog entry and consumes the attempt once", () => {
    const { resolve, reference } = fixture();
    expect(resolve(selected(reference))).toEqual({ sessionId: scope.sessionId, config: { source: display, codec: "h264" } });
    expect(() => resolve(selected(reference))).toThrow(/expired/);
  });

  it("rejects forged identifiers and references from other renderers or sessions", () => {
    const { resolve, reference } = fixture();
    expect(() => resolve({ sessionId: scope.sessionId, config: { source: display } })).toThrow(/picker/);
    expect(() => resolve(selected("forged"))).toThrow(/expired/);
    expect(() => resolve(selected(reference), 2)).toThrow(/expired/);
    expect(() => resolve(selected(reference, "other-room"))).toThrow(/expired/);
    expect(resolve(selected(reference))).toBeDefined();
  });

  it("invalidates refreshes and ignores stale async catalog completion", () => {
    const { catalog, attempt, reference, resolve } = fixture();
    catalog.begin(1, { ...scope, attemptId: "picker-2" });
    expect(() => catalog.replace(1, attempt, [display])).toThrow(/expired/);
    expect(() => resolve(selected(reference))).toThrow(/expired/);
  });

  it("preserves tokens across refreshes and lets Share consume them during discovery", () => {
    const { catalog, reference, resolve } = fixture();
    const refresh = catalog.begin(1, scope);
    expect(catalog.replace(1, refresh, [display])[0]).toBe(reference);
    const pending = catalog.begin(1, scope);
    expect(resolve(selected(reference))).toEqual(selectedSource(display));
    expect(() => catalog.replace(1, pending, [display])).toThrow(/expired/);
  });

  it("atomically replaces the inventory and revokes removed windows", () => {
    const { catalog, reference, resolve } = fixture();
    const other = { ...display, display_id: 43 };
    const both = catalog.begin(1, scope);
    const otherReference = catalog.replace(1, both, [display, other])[1]!;
    const refresh = catalog.begin(1, scope);
    expect(catalog.replace(1, refresh, [other, null])).toEqual([otherReference, null]);
    expect(() => resolve(selected(reference))).toThrow(/expired/);
    expect(resolve(selected(otherReference))).toEqual(selectedSource(other));
  });

  it("rejects an older refresh after a newer one has started", () => {
    const { catalog, reference } = fixture();
    const older = catalog.begin(1, scope);
    const newer = catalog.begin(1, scope);
    expect(() => catalog.replace(1, older, [])).toThrow(/expired/);
    expect(catalog.replace(1, newer, [display])).toEqual([reference]);
    catalog.release(1, scope);
    expect(() => catalog.replace(1, newer, [display])).toThrow(/expired/);
  });

  it.each([
    [{ kind: "windows_window", window: "88", owner_pid: 765, process_started: "100" }, { process_started: "101" }, "win32"],
    [{ kind: "windows_window", window: "88", owner_pid: 765, process_started: "100" }, { owner_pid: 766 }, "win32"],
    [{ kind: "windows_display", monitor: "88", device_name_hash: "100" }, { device_name_hash: "101" }, "win32"],
    [{ kind: "window", window_id: 88, owner_pid: 765 }, { owner_pid: 766 }, "darwin"],
  ] as const)("does not reuse authority when an OS identity changes: %j / %j", (original, change, platform) => {
    const { catalog } = fixture();
    const originalReference = catalog.replace(1, catalog.begin(1, scope), [original])[0]!;
    const changed = { ...original, ...change };
    const freshReference = catalog.replace(1, catalog.begin(1, scope), [changed])[0]!;
    expect(freshReference).not.toBe(originalReference);
    expect(() => catalog.prepareCoreArgs(1, "start_room_voice_screen_share", selected(originalReference), platform)).toThrow(/expired/);
    expect(catalog.prepareCoreArgs(1, "start_room_voice_screen_share", selected(freshReference), platform)).toEqual(selectedSource(changed));
  });

  it("renews the lifetime only after successful discovery", () => {
    vi.useFakeTimers();
    const { catalog, reference, resolve } = fixture();
    vi.advanceTimersByTime(50_000);
    catalog.replace(1, catalog.begin(1, scope), [display]);
    vi.advanceTimersByTime(20_000);
    expect(resolve(selected(reference))).toBeDefined();

    const failed = fixture();
    vi.advanceTimersByTime(50_000);
    const pending = failed.catalog.begin(1, scope);
    vi.advanceTimersByTime(10_000);
    expect(() => failed.catalog.replace(1, pending, [display])).toThrow(/expired/);
    expect(() => failed.resolve(selected(failed.reference))).toThrow(/expired/);
  });

  it("bounds source count and lifetime", () => {
    vi.useFakeTimers();
    const { catalog, attempt, reference, resolve } = fixture();
    const references = catalog.replace(1, attempt, [display, ...Array.from({ length: 256 }, (_, index) => ({ ...display, display_id: 1000 + index }))]);
    expect(references.slice(0, 256).every(Boolean)).toBe(true);
    expect(references[256]).toBeNull();
    vi.advanceTimersByTime(60_000);
    expect(() => resolve(selected(reference))).toThrow(/expired/);
  });

  it("does not let cleanup from an old dialog revoke a newer selection", () => {
    const { catalog } = fixture();
    const nextScope = { ...scope, attemptId: "picker-2" };
    const next = catalog.begin(1, nextScope);
    const reference = catalog.replace(1, next, [display])[0]!;
    catalog.release(1, scope);
    expect(catalog.prepareCoreArgs(1, "start_room_voice_screen_share", selected(reference), "darwin")).toBeDefined();
  });

  it.each(["leave_call", "join_room_voice", "logout"] as const)("revokes source authority on %s", (command) => {
    const { catalog, reference, resolve } = fixture();
    catalog.prepareCoreArgs(1, command, {}, "darwin");
    expect(() => resolve(selected(reference))).toThrow(/expired/);
  });

  it("preserves Linux portal selection and rejects injected OS identities there", () => {
    const { catalog } = fixture();
    const args = { sessionId: scope.sessionId, config: { codec: "av1", source: null } };
    expect(catalog.prepareCoreArgs(1, "start_room_voice_screen_share", args, "linux")).toBe(args);
    expect(() => catalog.prepareCoreArgs(1, "start_room_voice_screen_share", selected("injected"), "linux")).toThrow(/unavailable/);
  });

  it("allows macOS SCContentSharingPicker null sources while still rejecting forged OS identities", () => {
    const { catalog, reference } = fixture();
    const args = { sessionId: scope.sessionId, config: { codec: "h264", source: null } };
    expect(catalog.prepareCoreArgs(1, "start_room_voice_screen_share", args, "darwin")).toBe(args);
    // Starting with the system picker also retires any unused catalog entries.
    expect(() => catalog.prepareCoreArgs(1, "start_room_voice_screen_share", selected(reference), "darwin")).toThrow(/expired/);
    expect(() => catalog.prepareCoreArgs(1, "start_room_voice_screen_share", { sessionId: scope.sessionId, config: { source: display } }, "darwin")).toThrow(/picker/);
    // Windows still requires an explicit selected source reference.
    expect(() => catalog.prepareCoreArgs(1, "start_room_voice_screen_share", args, "win32")).toThrow(/picker/);
  });

  it("rejects missing or oversized picker scopes", () => {
    for (const invalid of [null, {}, [], { ...scope, attemptId: "x".repeat(129) }, { ...scope, sessionId: "" }]) {
      expect(() => selectionScope(invalid)).toThrow(/scope/);
    }
  });
});
