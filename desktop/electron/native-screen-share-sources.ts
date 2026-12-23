import { randomUUID } from "node:crypto";
import type { CoreCommandId } from "./core-command-ids";

export interface NativeScreenShareSelectionScope {
  sessionId: string;
  attemptId: string;
}

export type NativeScreenShareSource =
  | { kind: "display"; display_id: number }
  | { kind: "window"; window_id: number; owner_pid: number }
  | { kind: "windows_display"; monitor: string; device_name_hash: string }
  | { kind: "windows_window"; window: string; owner_pid: number; process_started: string };

interface Catalog {
  scope: NativeScreenShareSelectionScope;
  expiresAt: number;
  sources: Map<string, NativeScreenShareSource>;
}

const MAX_SOURCES = 256;
const SOURCE_LIFETIME_MS = 60_000;
const SELECTION_EXPIRED = "Screen selection expired or is unavailable. Refresh sources and select it again.";

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

export function selectionScope(value: unknown): NativeScreenShareSelectionScope {
  const scope = record(value);
  if (typeof scope?.sessionId !== "string" || !scope.sessionId || scope.sessionId.length > 256
    || typeof scope.attemptId !== "string" || !scope.attemptId || scope.attemptId.length > 128) {
    throw new Error("Invalid native screen selection scope");
  }
  return { sessionId: scope.sessionId, attemptId: scope.attemptId };
}

function nativeId(value: string): number | null {
  if (!/^[1-9]\d{0,9}$/.test(value)) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) && id <= 0xffff_ffff ? id : null;
}

function sourceIdentity(source: NativeScreenShareSource): string {
  switch (source.kind) {
    case "display": return JSON.stringify([source.kind, source.display_id]);
    case "window": return JSON.stringify([source.kind, source.window_id, source.owner_pid]);
    case "windows_display": return JSON.stringify([source.kind, source.monitor, source.device_name_hash]);
    case "windows_window": return JSON.stringify([source.kind, source.window, source.owner_pid, source.process_started]);
  }
}

/** OS identifier parsing belongs to the trusted source-catalog adapter, never React. */
export function resolveMacSourceIdentity(sourceId: string, displayId: string, ownerPid?: number): NativeScreenShareSource | null {
  if (sourceId.startsWith("screen:")) {
    const id = nativeId(displayId);
    return id ? { kind: "display", display_id: id } : null;
  }
  const match = /^window:([1-9]\d{0,9}):\d+$/.exec(sourceId);
  const id = match ? nativeId(match[1]!) : null;
  return id && Number.isInteger(ownerPid) && ownerPid! > 0 && ownerPid! <= 0x7fff_ffff
    ? { kind: "window", window_id: id, owner_pid: ownerPid! } : null;
}

/** One bounded, ephemeral picker catalog per renderer. Tokens never grant arbitrary OS IDs. */
export class NativeScreenShareSourceCatalog {
  private readonly catalogs = new Map<number, Catalog>();

  begin(rendererId: number, rawScope: unknown): Catalog {
    const scope = selectionScope(rawScope);
    for (const [id, catalog] of this.catalogs) {
      if (catalog.expiresAt <= Date.now()) this.catalogs.delete(id);
    }
    if (!this.catalogs.has(rendererId) && this.catalogs.size >= 8) {
      throw new Error("Too many active screen pickers");
    }
    const previous = this.catalogs.get(rendererId);
    const sameAttempt = previous?.scope.sessionId === scope.sessionId && previous.scope.attemptId === scope.attemptId;
    // Keep the last inventory usable while a refresh is in flight. A new catalog
    // object also prevents an older request from committing after a newer one.
    const catalog: Catalog = { scope,
      expiresAt: sameAttempt ? previous.expiresAt : Date.now() + SOURCE_LIFETIME_MS,
      sources: sameAttempt ? previous.sources : new Map() };
    this.catalogs.set(rendererId, catalog);
    return catalog;
  }

  replace(rendererId: number, catalog: Catalog, sources: readonly (NativeScreenShareSource | null)[]): (string | null)[] {
    if (this.catalogs.get(rendererId) !== catalog || catalog.expiresAt <= Date.now()) throw new Error(SELECTION_EXPIRED);
    const references = new Map([...catalog.sources].map(([reference, source]) => [sourceIdentity(source), reference]));
    const refreshed = new Map<string, NativeScreenShareSource>();
    const result = sources.map((source) => {
      if (!source) return null;
      const identity = sourceIdentity(source);
      const reference = references.get(identity) ?? randomUUID();
      if (!refreshed.has(reference) && refreshed.size >= MAX_SOURCES) return null;
      references.set(identity, reference);
      refreshed.set(reference, source);
      return reference;
    });
    // Publish one complete inventory, revoking removed sources. Only a successful
    // refresh renews its lifetime; failed discovery cannot keep stale tokens alive.
    catalog.sources = refreshed;
    catalog.expiresAt = Date.now() + SOURCE_LIFETIME_MS;
    return result;
  }

  release(rendererId: number, scope?: NativeScreenShareSelectionScope): void {
    const current = this.catalogs.get(rendererId);
    if (!scope || (current?.scope.sessionId === scope.sessionId && current.scope.attemptId === scope.attemptId)) {
      this.catalogs.delete(rendererId);
    }
  }

  prepareCoreArgs(rendererId: number, command: CoreCommandId, args: unknown, platform = process.platform): unknown {
    if (command === "leave_call" || command === "join_room_voice" || command === "logout") {
      this.release(rendererId);
      return args;
    }
    if (command !== "start_room_voice_screen_share") return args;
    const request = record(args);
    const config = record(request?.config);
    if (!request || !config || typeof request.sessionId !== "string") throw new Error("Invalid screen-share request");
    if (platform !== "darwin" && platform !== "win32") {
      if (config.source != null) throw new Error("Selected native sources are unavailable for this backend");
      return args;
    }
    if (platform === "darwin" && config.source == null) {
      // macOS 14.0+ SCContentSharingPicker authorizes the video selection itself.
      this.release(rendererId);
      return args;
    }
    const selected = record(config.source);
    if (selected?.kind !== "selected" || typeof selected.reference !== "string" || selected.reference.length > 128
      || Object.keys(selected).some((key) => key !== "kind" && key !== "reference")) {
      throw new Error("Choose a screen or window from the native source picker");
    }
    const catalog = this.catalogs.get(rendererId);
    const source = catalog?.sources.get(selected.reference);
    if (!catalog || catalog.scope.sessionId !== request.sessionId || catalog.expiresAt <= Date.now() || !source) {
      throw new Error(SELECTION_EXPIRED);
    }
    const windowsSource = source.kind === "windows_display" || source.kind === "windows_window";
    if (windowsSource !== (platform === "win32")) throw new Error(SELECTION_EXPIRED);
    // One-shot resolution. A failed/cancelled start requires refreshed source authority.
    this.catalogs.delete(rendererId);
    return { ...request, config: { ...config, source } };
  }
}
