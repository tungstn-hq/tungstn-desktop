import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rm, type FileHandle } from "node:fs/promises";
import path from "node:path";

export type UploadPurpose = "attachment" | "avatar" | "emoticon" | "role-icon";
const MAX_AVATAR_BYTES = 50 * 1024 * 1024;
export const MAX_EMOTICON_BYTES = 8 * 1024 * 1024;
export const MAX_ROLE_ICON_BYTES = 8 * 1024 * 1024;
const MAX_CONCURRENT_GRANTS = 32;
export const CHUNK_BYTES = 1024 * 1024;
const GRANT_LIFETIME_MS = 60 * 60_000;
const JOB_NAME = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const RETRYABLE_REMOVE_CODES = new Set(["EBUSY", "EPERM", "ENOTEMPTY"]);
const DEFERRED_REMOVE_DELAYS_MS = [500, 2000];

function isRetryableRemoveError(error: unknown): boolean {
  if (!(error instanceof Error) || !("code" in error)) return false;
  const code = (error as NodeJS.ErrnoException).code;
  return typeof code === "string" && RETRYABLE_REMOVE_CODES.has(code);
}

interface Grant {
  id: string;
  owner: number;
  purpose: UploadPurpose;
  size: number;
  offset: number;
  directory: string;
  busy: boolean;
  discardRequested?: boolean;
  writeHandle?: FileHandle;
  timeout?: NodeJS.Timeout;
}

export interface WithFileOptions {
  retainOnError?: boolean;
  retainOnSuccess?: boolean;
}

function validateSize(purpose: UploadPurpose, size: number) {
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new Error("Invalid file size");
  }
  if (purpose === "avatar" && size > MAX_AVATAR_BYTES) {
    throw new Error("Avatar files cannot exceed 50 MB");
  }
  if (purpose === "emoticon" && size > MAX_EMOTICON_BYTES) {
    throw new Error("Emoji and sticker images cannot exceed 8 MiB");
  }
  if (purpose === "role-icon" && size > MAX_ROLE_ICON_BYTES) {
    throw new Error("Role icon images cannot exceed 8 MiB");
  }
}

async function writeAll(handle: FileHandle, bytes: Uint8Array): Promise<void> {
  let written = 0;
  while (written < bytes.length) {
    const result = await handle.write(bytes, written, bytes.length - written);
    if (result.bytesWritten <= 0) {
      throw new Error("Short write while staging upload file");
    }
    written += result.bytesWritten;
  }
}

export class UploadFileGrants {
  private readonly entries = new Map<string, Grant>();
  private readonly ownerGenerations = new Map<number, number>();
  private ready?: Promise<void>;

  constructor(
    private readonly root: () => string,
    private readonly lifetimeMs = GRANT_LIFETIME_MS,
    private readonly removeDir: (directory: string) => Promise<void> = (directory) =>
      rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }),
    private readonly deferredRemoveDelaysMs: readonly number[] = DEFERRED_REMOVE_DELAYS_MS,
  ) {}

  initialize(): Promise<void> {
    return this.ready ??= this.prepareDirectory();
  }

  private async prepareDirectory() {
    const root = this.root();
    await mkdir(root, { recursive: true, mode: 0o700 });
    if (!(await lstat(root)).isDirectory()) throw new Error("Invalid upload staging directory");
    // The single-instance lock is held. Remove jobs left by a terminated desktop process.
    for (const name of await readdir(root)) {
      if (JOB_NAME.test(name)) await rm(path.join(root, name), { recursive: true, force: true });
    }
  }

  private arm(entry: Grant) {
    clearTimeout(entry.timeout);
    entry.timeout = setTimeout(() => {
      if (!entry.busy) void this.remove(entry).catch(console.error);
    }, this.lifetimeMs);
    entry.timeout.unref();
  }

  private async closeWriteHandle(entry: Grant) {
    const handle = entry.writeHandle;
    entry.writeHandle = undefined;
    if (handle) {
      await handle.close().catch(() => {});
    }
  }

  private scheduleDeferredRemove(directory: string, attempt = 0) {
    const delay = this.deferredRemoveDelaysMs[attempt];
    if (delay === undefined) return;
    const timer = setTimeout(() => {
      void this.removeDir(directory).catch((error) => {
        if (isRetryableRemoveError(error)) {
          this.scheduleDeferredRemove(directory, attempt + 1);
        }
      });
    }, delay);
    timer.unref();
  }

  private async remove(entry: Grant) {
    entry.busy = true;
    clearTimeout(entry.timeout);
    await this.closeWriteHandle(entry);
    try {
      await this.removeDir(entry.directory);
    } catch (error) {
      if (isRetryableRemoveError(error)) {
        this.scheduleDeferredRemove(entry.directory);
        return;
      }
      throw error;
    } finally {
      this.entries.delete(entry.id);
    }
  }

  async discardAllForOwner(owner: number): Promise<void> {
    this.ownerGenerations.set(owner, (this.ownerGenerations.get(owner) ?? 0) + 1);
    const owned = [...this.entries.values()].filter(entry => entry.owner === owner);
    const removable: Grant[] = [];
    for (const entry of owned) {
      if (entry.busy) {
        entry.discardRequested = true;
      } else {
        entry.busy = true;
        clearTimeout(entry.timeout);
        removable.push(entry);
      }
    }
    await Promise.allSettled(removable.map(entry => this.remove(entry)));
  }

  async begin(owner: number, purpose: UploadPurpose, size: number): Promise<string> {
    validateSize(purpose, size);
    const generation = this.ownerGenerations.get(owner) ?? 0;
    await this.initialize();
    if ((this.ownerGenerations.get(owner) ?? 0) !== generation) {
      throw new Error("File grant was discarded");
    }
    if (this.entries.size >= MAX_CONCURRENT_GRANTS) {
      throw new Error("Too many pending file transfers");
    }
    const id = randomUUID();
    const entry: Grant = { id, owner, purpose, size, offset: 0, directory: path.join(this.root(), id), busy: true };
    this.entries.set(id, entry);
    try {
      await mkdir(entry.directory, { mode: 0o700 });
    } catch (error) {
      this.entries.delete(id);
      throw error;
    }
    try {
      if (entry.discardRequested || (this.ownerGenerations.get(owner) ?? 0) !== generation) {
        throw new Error("File grant was discarded");
      }
      const file = await open(path.join(entry.directory, "source"), "wx", 0o600);
      if (size === 0) {
        await file.close();
      } else {
        entry.writeHandle = file;
      }
      if (entry.discardRequested || (this.ownerGenerations.get(owner) ?? 0) !== generation) {
        throw new Error("File grant was discarded");
      }
      entry.busy = false;
      this.arm(entry);
      return id;
    } catch (error) {
      await this.remove(entry);
      throw error;
    }
  }

  private acquire(owner: number, id: unknown): Grant {
    const entry = typeof id === "string" && this.entries.get(id);
    if (!entry || entry.owner !== owner || entry.busy) throw new Error("File grant is unavailable");
    entry.busy = true;
    clearTimeout(entry.timeout);
    return entry;
  }

  async discard(owner: number, id: unknown) {
    const entry = typeof id === "string" ? this.entries.get(id) : undefined;
    if (!entry || entry.owner !== owner) throw new Error("File grant is unavailable");
    if (entry.busy) {
      entry.discardRequested = true;
      return;
    }
    entry.busy = true;
    clearTimeout(entry.timeout);
    await this.remove(entry);
  }

  async append(owner: number, id: unknown, bytes: unknown) {
    const entry = this.acquire(owner, id);
    try {
      if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > CHUNK_BYTES || bytes.length > entry.size - entry.offset) {
        throw new Error("Invalid upload chunk");
      }
      if (!entry.writeHandle) {
        throw new Error("Upload write stream is closed");
      }
      await writeAll(entry.writeHandle, bytes);
      entry.offset += bytes.length;
      if (entry.offset === entry.size) {
        await this.closeWriteHandle(entry);
      }
      if (entry.discardRequested) {
        throw new Error("File grant was discarded");
      }
      entry.busy = false;
      this.arm(entry);
    } catch (error) {
      await this.remove(entry);
      throw error;
    }
  }

  async withFile<T>(
    owner: number,
    id: unknown,
    purpose: UploadPurpose,
    action: (file: string) => Promise<T>,
    options?: WithFileOptions,
  ): Promise<T> {
    const entry = this.acquire(owner, id);
    if (entry.purpose !== purpose || entry.offset !== entry.size || entry.writeHandle) {
      await this.remove(entry);
      throw new Error("Invalid file grant");
    }
    try {
      const result = await action(path.join(entry.directory, "source"));
      if (options?.retainOnSuccess === true && !entry.discardRequested) {
        entry.busy = false;
        this.arm(entry);
      } else {
        await this.remove(entry);
      }
      return result;
    } catch (error) {
      if (options?.retainOnError === true && !entry.discardRequested) {
        entry.busy = false;
        this.arm(entry);
      } else {
        await this.remove(entry);
      }
      throw error;
    }
  }

  // Snapshot through the selected handle so renaming the original cannot change the grant's contents.
  async selected(owner: number, purpose: UploadPurpose, selectedPath: string) {
    const generation = this.ownerGenerations.get(owner) ?? 0;
    const before = await lstat(selectedPath, { bigint: true });
    if (!before.isFile()) throw new Error("Select a regular file");
    validateSize(purpose, Number(before.size));
    const canonical = await realpath(selectedPath);
    const file = await open(canonical, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const stat = await file.stat({ bigint: true });
      if (!stat.isFile() || stat.ino !== before.ino || stat.dev !== before.dev || stat.size !== before.size) {
        throw new Error("Selected file changed");
      }
      if ((this.ownerGenerations.get(owner) ?? 0) !== generation) {
        throw new Error("File grant was discarded");
      }
      const size = Number(stat.size);
      const grantId = await this.begin(owner, purpose, size);
      try {
        for (let offset = 0; offset < size;) {
          const bytes = await readChunk(file, offset, size);
          await this.append(owner, grantId, bytes);
          offset += bytes.length;
        }
        if ((this.ownerGenerations.get(owner) ?? 0) !== generation) {
          throw new Error("File grant was discarded");
        }
        return { grantId, filename: path.basename(selectedPath), size };
      } catch (error) {
        if (this.entries.has(grantId)) await this.discard(owner, grantId);
        throw error;
      }
    } finally { await file.close(); }
  }

  async read(owner: number, id: unknown, offset: unknown): Promise<Uint8Array> {
    const entry = this.acquire(owner, id);
    try {
      if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0 || offset >= entry.size || entry.offset !== entry.size) {
        throw new Error("Invalid file grant offset");
      }
      const file = await open(path.join(entry.directory, "source"), "r");
      try { return await readChunk(file, offset, entry.size); } finally { await file.close(); }
    } finally {
      if (entry.discardRequested) {
        await this.remove(entry);
      } else {
        entry.busy = false;
        this.arm(entry);
      }
    }
  }
}

async function readChunk(file: FileHandle, offset: number, size: number): Promise<Uint8Array> {
  const bytes = new Uint8Array(Math.min(CHUNK_BYTES, size - offset));
  const { bytesRead } = await file.read(bytes, 0, bytes.length, offset);
  if (!bytesRead) throw new Error("Selected file changed");
  return bytes.subarray(0, bytesRead);
}
