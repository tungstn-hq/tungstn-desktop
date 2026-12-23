import { describe, expect, it } from "vitest";
import type { DesktopCapturerSource } from "electron";
import {
  matchWindowsPreviewDisplay,
  matchWindowsSourcePreview,
  parseWindowsSources,
  type WindowsPreviewDisplay,
  type WindowsSource,
} from "./windows-screen-share-sources";
import { NativeScreenShareSourceCatalog } from "./native-screen-share-sources";

const window = { kind: "windows_window", window: "9007199254740993", owner_pid: 42, process_started: "134064200000000000" } as const;
const entry = { name: "Test window", source: window };
describe("Windows native source authority", () => {
  it("preserves native 64-bit identities exactly", () => {
    expect(parseWindowsSources(JSON.stringify([entry]))).toEqual([entry]);
    expect(parseWindowsSources(JSON.stringify([{ name: "Display", source: {
      kind: "windows_display", monitor: "65537", device_name_hash: "18446744073709551615",
    } }]))).toHaveLength(1);
  });
  it("rejects lossy, zero, overflowed and malformed identity fields", () => {
    for (const source of [
      { ...window, window: 9007199254740993 }, { ...window, window: "0" },
      { ...window, window: "9223372036854775808" }, { ...window, process_started: "18446744073709551616" },
      { ...window, owner_pid: 0 }, { ...window, owner_pid: 0.5 },
      { ...window, process_started: "+1" }, { ...window, arbitrary: "handle" },
      { kind: "window", window_id: 42, owner_pid: 42 },
    ]) expect(() => parseWindowsSources(JSON.stringify([{ ...entry, source }]))).toThrow();
    expect(() => parseWindowsSources(JSON.stringify(Array(257).fill(entry)))).toThrow();
  });
  it("requires a one-shot Windows catalog reference bound to renderer and room", () => {
    const catalog = new NativeScreenShareSourceCatalog();
    const scope = { sessionId: "room-1", attemptId: "attempt-1" };
    const attempt = catalog.begin(1, scope);
    const reference = catalog.replace(1, attempt, [window])[0]!;
    const request = { sessionId: scope.sessionId, config: { source: { kind: "selected", reference } } };
    const resolve = (args: unknown, rendererId = 1, platform: NodeJS.Platform = "win32") => catalog.prepareCoreArgs(rendererId, "start_room_voice_screen_share", args, platform);
    expect(() => resolve({ ...request, config: { source: window } })).toThrow(/picker/);
    expect(() => resolve(request, 2)).toThrow(/expired/);
    expect(() => resolve({ ...request, sessionId: "room-2" })).toThrow(/expired/);
    expect(() => resolve(request, 1, "darwin")).toThrow(/expired/);
    expect(resolve(request)).toEqual({ ...request, config: { source: window } });
    expect(() => resolve(request)).toThrow(/expired/);
  });
});

describe("Windows picker previews", () => {
  const leftBounds = { x: -2560, y: 120, width: 2560, height: 1440 };
  const rightBounds = { x: 0, y: 0, width: 3840, height: 2160 };
  const displays: WindowsPreviewDisplay[] = [
    { id: "second", label: "Secondary", isPrimary: false, bounds: rightBounds, scaleFactor: 2, frequency: 160 },
    { id: "first", label: "Primary", isPrimary: true, bounds: leftBounds, scaleFactor: 1.5, frequency: 144 },
  ];
  const display: WindowsSource = { name: "Native monitor", display_bounds: leftBounds,
    source: { kind: "windows_display", monitor: "65537", device_name_hash: "123" } };
  const preview = (id: string, displayId = "") => ({ id, display_id: displayId, name: "Same title" } as DesktopCapturerSource);

  it("matches exact window handles without converting 64-bit identities to numbers", () => {
    const expected = preview(`window:${window.window}:0`);
    expect(matchWindowsSourcePreview(entry, [preview("window:9007199254740992:0"), expected], displays)).toBe(expected);
    expect(matchWindowsSourcePreview(entry, [preview(`window:${window.window}:1`)], [])).toBeDefined();
    expect(matchWindowsSourcePreview(entry, [preview(`screen:${window.window}:0`)], [])).toBeUndefined();
  });

  it("matches displays by physical bounds and display ID, regardless of inventory order", () => {
    const expected = preview("screen:5:0", "first");
    expect(matchWindowsSourcePreview(display, [preview("screen:0:0", "second"), expected], displays)).toBe(expected);
    expect(matchWindowsSourcePreview({ ...display, display_bounds: { ...leftBounds, width: 2558 } }, [expected], displays)).toBe(expected);
    expect(matchWindowsSourcePreview({ ...display, display_bounds: { ...leftBounds, width: 2556 } }, [expected], displays)).toBeUndefined();
  });

  it("does not guess from names, list order, missing metadata, or ambiguous monitor bounds", () => {
    const previews = [preview("screen:0:0", "first")];
    expect(matchWindowsSourcePreview({ ...display, display_bounds: undefined }, previews, displays)).toBeUndefined();
    expect(matchWindowsSourcePreview(display, previews, [displays[0]!])).toBeUndefined();
    expect(matchWindowsSourcePreview(display, previews, [...displays, { ...displays[1]!, id: "duplicate" }])).toBeUndefined();
    expect(matchWindowsSourcePreview(display, [preview("screen:0:0")], displays)).toBeUndefined();
  });

  it("validates display bounds without changing the native capture identity", () => {
    expect(parseWindowsSources(JSON.stringify([display]))).toEqual([display]);
    for (const bounds of [null, {}, { ...leftBounds, x: "-2560" }, { ...leftBounds, width: 0 }, { ...leftBounds, height: 1.5 }]) {
      expect(() => parseWindowsSources(JSON.stringify([{ ...display, display_bounds: bounds }]))).toThrow(/bounds/);
    }
  });

  it("validates optional descendant_pids and matches preview displays directly", () => {
    const withChildren: WindowsSource = { ...entry, descendant_pids: [101, 202, 303] };
    expect(parseWindowsSources(JSON.stringify([withChildren]))).toEqual([withChildren]);
    expect(parseWindowsSources(JSON.stringify([{ ...entry, descendant_pids: [] }]))).toEqual([entry]);
    for (const invalidPids of [
      null,
      "101",
      [0],
      [-5],
      [1.5],
      [0x1_0000_0000],
      Array.from({ length: 65 }, (_, index) => index + 1),
    ]) {
      expect(() => parseWindowsSources(JSON.stringify([{ ...entry, descendant_pids: invalidPids }]))).toThrow(/descendant PIDs/);
    }
    expect(() => parseWindowsSources(JSON.stringify([{ ...display, descendant_pids: [10] }]))).toThrow(/descendant PIDs/);

    expect(matchWindowsPreviewDisplay(display, displays)).toEqual(displays[1]);
    expect(matchWindowsPreviewDisplay(entry, displays)).toBeUndefined();
  });
});
