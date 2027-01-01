import { createHash, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { link, lstat, mkdir, open, readdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { removeRetiredAccountDownloads } from "./media-download-registry";
import { pruneOrphanedNotificationSounds } from "./notification-files";

type RestoreOptions = {
  clientId?: string;
  includeLegacy?: boolean;
  clearRuntime?: (clientId: string, clearSharedLedger: boolean) => Promise<void>;
};
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
let queue: Promise<unknown> = Promise.resolve();
const accessedAccounts = new Map<string, string>();
const hashOwner = (owner: string) => createHash("sha256").update(owner).digest("hex");
const stampPath = (profile: string, hash: string) => path.join(profile, "account-storage", ".clean-" + hash);
type Retirement = { owner: string; generation: string; store_id: string | null; unverified?: true };
const pendingSignals = new Map<string, Retirement>();
const signalPath = (profile: string, hash: string) => path.join(profile, "account-storage", ".pending-hard-" + hash);
const missing = (err: unknown) => (err as NodeJS.ErrnoException)?.code === "ENOENT";

function readOptional(file: string): string | undefined {
  try { return readFileSync(file, "utf8"); }
  catch (err) { if (missing(err)) return undefined; throw err; }
}

function nativeRuntime(core: string, hash: string): { generation: string; directory?: string } | undefined {
  const raw = readOptional(path.join(core, ".account-runtime-" + hash));
  if (raw === undefined) return undefined;
  if (uuid.test(raw)) return { generation: raw };
  const record = JSON.parse(raw) as Record<string, unknown>;
  if (typeof record.generation !== "string" || !uuid.test(record.generation)) throw new Error("Invalid native account runtime");
  if (record.directory == null) return { generation: record.generation };
  if (typeof record.directory !== "string" || !path.isAbsolute(record.directory)
      || path.normalize(record.directory) !== record.directory || path.basename(record.directory) !== "account-storage") {
    throw new Error("Invalid desktop recovery directory");
  }
  return { generation: record.generation, directory: record.directory };
}

function runtimeFallback(runtime: ReturnType<typeof nativeRuntime>, latest: string | undefined, hash: string): Retirement | undefined {
  if (!runtime?.directory || latest === runtime.generation) return undefined;
  const file = path.join(runtime.directory, ".pending-hard-" + hash);
  const entry = lstatSync(file, { throwIfNoEntry: false });
  if (!entry) return undefined;
  if (!entry.isFile() || entry.size > 16 * 1024) throw new Error("Invalid desktop recovery file");
  const raw = readOptional(file);
  if (raw === undefined) return undefined;
  const record = parseRetirement(JSON.parse(raw), hash);
  return record.generation === runtime.generation ? record : undefined;
}

function persistSignal(file: string, record: Retirement) {
  const directory = path.dirname(file);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = path.join(directory, ".desktop-clean-tmp-" + randomUUID());
  try {
    const fd = openSync(temporary, "wx", 0o600);
    try { writeFileSync(fd, JSON.stringify(record)); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temporary, file);
    if (process.platform !== "win32") {
      const dir = openSync(directory, "r");
      try { fsyncSync(dir); } finally { closeSync(dir); }
    }
  } finally { rmSync(temporary, { force: true }); }
}

function parseRetirement(value: unknown, hash: string): Retirement {
  const r = value as Partial<Retirement> | null;
  if (!r || typeof r.owner !== "string" || hashOwner(r.owner) !== hash
      || typeof r.generation !== "string" || !uuid.test(r.generation)
      || (r.store_id != null && (typeof r.store_id !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(r.store_id)))) {
    throw new Error("Invalid native account retirement");
  }
  return { owner: r.owner, generation: r.generation, store_id: r.store_id ?? null, ...(r.unverified === true && { unverified: true }) };
}

// The sidecar published this runtime UUID before adopting the SDK session.
// A late event from a superseded runtime cannot authorize a destructive wipe.
export function recordHardRetirement(core: string, profile: string, owner: string, proof: unknown): boolean {
  const hash = hashOwner(owner);
  const record = parseRetirement({ ...(proof as object), owner }, hash);
  try {
    if (nativeRuntime(core, hash)?.generation !== record.generation
        || readOptional(path.join(core, ".last-retirement-" + hash)) === record.generation) return false;
  } catch {
    // Gate immediately if the volume is offline. Recheck the runtime when it
    // returns before a delayed event can authorize removal of any files.
    record.unverified = true;
  }
  const pending = signalPath(profile, hash);
  pendingSignals.set(pending, record);
  try { persistSignal(pending, record); }
  catch { console.warn("[storage] Desktop retirement durability incomplete"); }
  return true;
}

export function assertAccountMayWrite(coreDirectory: string, userData: string, owner: unknown): void {
  if (typeof owner !== "string" || !owner) throw new Error("Account identity is unavailable");
  const hash = hashOwner(owner);
  const pending = signalPath(userData, hash);
  if (pendingSignals.has(pending) || lstatSync(pending, { throwIfNoEntry: false })) throw new Error("Account retirement in progress");
  for (const prefix of [".retirement-", ".logout-"]) {
    if (lstatSync(path.join(coreDirectory, prefix + hash), { throwIfNoEntry: false })) throw new Error("Account retirement in progress");
  }
  const latest = readOptional(path.join(coreDirectory, ".last-retirement-" + hash));
  const stamp = stampPath(userData, hash);
  if (latest !== undefined && (!uuid.test(latest) || readOptional(stamp) !== latest)) {
    throw new Error("Local account cleanup must finish");
  }
  const runtime = nativeRuntime(coreDirectory, hash);
  if (runtimeFallback(runtime, latest, hash)) throw new Error("Account retirement in progress");
  if (runtime) {
    accessedAccounts.set(stamp, owner);
  }
}

async function syncDirectory(directory: string): Promise<void> {
  if (process.platform === "win32") return;
  const dir = await open(directory, "r");
  try { await dir.sync(); } finally { await dir.close(); }
}

async function writeReceipt(receipt: string, value = "", exclusive = false): Promise<void> {
  const directory = path.dirname(receipt);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = path.join(directory, ".desktop-clean-tmp-" + randomUUID());
  try {
    const file = await open(temporary, "wx", 0o600);
    try { await file.writeFile(value); await file.sync(); } finally { await file.close(); }
    if (exclusive) await link(temporary, receipt);
    else await rename(temporary, receipt);
    await syncDirectory(directory);
  } finally { await rm(temporary, { force: true }); }
}

async function cleanProfile(userData: string, hash: string, coreDirectory: string): Promise<void> {
  const drafts = path.join(userData, "local-drafts-v1");
  await rm(path.join(drafts, hash), { recursive: true, force: true });
  try { await syncDirectory(drafts); } catch (err) { if (!missing(err)) throw err; }
  await removeRetiredAccountDownloads(new Set([hash]), {
    stagingDir: path.join(userData, "download-staging"),
  });
  await pruneOrphanedNotificationSounds(userData, coreDirectory);
}

async function cleanAccount(coreDirectory: string, userData: string, hash: string, options: RestoreOptions): Promise<void> {
  const journal = path.join(coreDirectory, ".retirement-" + hash);
  const stamp = stampPath(userData, hash);
  const pending = signalPath(userData, hash);
  const saved = readOptional(pending);
  const runtime = nativeRuntime(coreDirectory, hash);
  const latest = readOptional(path.join(coreDirectory, ".last-retirement-" + hash));
  const current = runtime?.generation;
  let signal = pendingSignals.get(pending) ?? (saved === undefined ? undefined : parseRetirement(JSON.parse(saved), hash))
    ?? runtimeFallback(runtime, latest, hash);
  if (signal && saved === undefined) {
    try { persistSignal(pending, signal); } catch { console.warn("[storage] Desktop retirement durability incomplete"); }
  }
  let raw: string | undefined;
  let record: Retirement | undefined;
  try {
    raw = readOptional(journal);
    if (raw !== undefined) record = parseRetirement(JSON.parse(raw), hash);
  } catch (err) { if (!signal) throw err; raw = undefined; }
  if (signal?.unverified && (current !== signal.generation || latest === signal.generation)) {
    await rm(pending, { force: true });
    pendingSignals.delete(pending);
    signal = undefined;
  }
  const stillRetired = signal && current === signal.generation && latest !== signal.generation;
  // Recover the core's exact original locator once its storage is writable.
  // Create exclusively so a later runtime's journal cannot be overwritten.
  if (!record && signal && stillRetired) {
    record = signal;
    const receipt = path.join(coreDirectory, ".desktop-clean-" + hash + "-" + signal.generation);
    if (!lstatSync(receipt, { throwIfNoEntry: false })
        && readOptional(path.join(coreDirectory, ".last-retirement-" + hash)) !== signal.generation
        && nativeRuntime(coreDirectory, hash)?.generation === signal.generation) {
      try {
        const nativeRecord = { owner: signal.owner, generation: signal.generation, store_id: signal.store_id };
        await writeReceipt(journal, JSON.stringify(nativeRecord), true);
        raw = readOptional(journal);
      } catch { /* The independent profile journal keeps the fence until retry. */ }
    }
  }
  const owner = record?.owner ?? signal?.owner ?? accessedAccounts.get(stamp) ?? options.clientId;
  const generation = record?.generation ?? signal?.generation ?? latest;
  let sharedReceipt: string | undefined;
  if (record) {
    const receipt = path.join(coreDirectory, ".desktop-clean-" + hash + "-" + record.generation);
    try { if (!(await lstat(receipt)).isFile()) throw new Error("Invalid native cleanup receipt"); }
    catch (err) { if (!missing(err)) throw err; sharedReceipt = receipt; }
    if (raw !== undefined && readOptional(journal) !== raw) return;
  } else if (!signal && lstatSync(path.join(coreDirectory, ".logout-" + hash), { throwIfNoEntry: false })) {
    if (options.includeLegacy) await cleanProfile(userData, hash, coreDirectory);
    return;
  }
  if (generation === undefined) return;
  if (!uuid.test(generation)) throw new Error("Invalid native retirement generation");
  if (readOptional(stamp) !== generation) {
    if (owner) await options.clearRuntime?.(owner, !!sharedReceipt);
    await cleanProfile(userData, hash, coreDirectory);
    await writeReceipt(stamp, generation);
    accessedAccounts.delete(stamp);
  }
  // Never authorize re-adoption while only the profile-local fallback exists.
  // Once this receipt is published, JS must never re-create that generation's
  // canonical journal, even if native adoption unlinks it concurrently.
  if (sharedReceipt && raw !== undefined && readOptional(journal) === raw) await writeReceipt(sharedReceipt);
  if (signal && (raw !== undefined || !stillRetired)) {
    // A newer offline adoption may have no native retirement witness. Align
    // only the local stamp after the old files have been durably purged.
    if (!record && latest && latest !== generation) await writeReceipt(stamp, latest);
    await rm(pending, { force: true });
    await syncDirectory(path.dirname(pending));
    pendingSignals.delete(pending);
  }
}

export function retryRetiredAccountCleanup(coreDirectory: string, userData: string, options: RestoreOptions = { includeLegacy: true }): Promise<void> {
  const work = queue.then(async () => {
    const hashes = new Set<string>();
    if (options.clientId) hashes.add(hashOwner(options.clientId));
    else {
      for (const name of await readdir(coreDirectory)) {
        const hash = /^\.(?:account-runtime|retirement|last-retirement|logout)-([0-9a-f]{64})$/.exec(name)?.[1];
        if (hash) hashes.add(hash);
      }
      let files: string[] = [];
      try { files = await readdir(path.join(userData, "account-storage")); }
      catch (err) { if (!missing(err)) throw err; }
      for (const name of [...files, ...[...pendingSignals.keys()].map(file => path.basename(file))]) {
        const hash = /^\.pending-hard-([0-9a-f]{64})$/.exec(name)?.[1];
        if (hash) hashes.add(hash);
      }
    }
    for (const hash of hashes) {
      try { await cleanAccount(coreDirectory, userData, hash, options); }
      catch (err) {
        if (options.clientId) throw err;
        // The journal or a mismatched profile stamp keeps this account gated.
        console.warn("[storage] Retired account cleanup remains pending");
      }
    }
  });
  queue = work.catch(() => undefined);
  return work;
}
