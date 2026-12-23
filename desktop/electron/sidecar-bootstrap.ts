import { hkdfSync, randomBytes, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

interface StorageCipher {
  encryptString(plainText: string): Buffer;
  decryptString(cipherText: Buffer): string;
}

// Publish the wrapped key only after it has been written completely. Another
// process opening the same profile must always select the same winning key.
export function loadStorageKey(directory: string, cipher: StorageCipher): Buffer {
  const file = path.join(directory, "core-storage-key.v1");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const readKey = () => {
    const value = cipher.decryptString(readFileSync(file));
    if (!/^[0-9a-f]{64}$/.test(value)) throw new Error("Invalid protected storage key");
    return Buffer.from(value, "hex");
  };
  try { return readKey(); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }

  const temporary = file + "." + randomUUID();
  const key = randomBytes(32);
  const fd = openSync(temporary, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, cipher.encryptString(key.toString("hex")));
      fsyncSync(fd);
    } finally { closeSync(fd); }
    try { linkSync(temporary, file); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    if (process.platform !== "win32") {
      const directoryFd = openSync(directory, "r");
      try { fsyncSync(directoryFd); } finally { closeSync(directoryFd); }
    }
    return readKey();
  } finally { key.fill(0); unlinkSync(temporary); }
}

// The fixed-width prefix is consumed before the JSON-lines command reader.
export function sidecarBootstrapFrame(storageKey: Buffer, presentation: Buffer, encodedVideo: Buffer): Buffer {
  if (storageKey.length !== 32 || presentation.length !== 16 || encodedVideo.length !== 32) {
    throw new Error("Invalid sidecar bootstrap keys");
  }
  const profileKey = Buffer.from(hkdfSync("sha256", storageKey, "Tungstn desktop storage v1", "sidecar profile", 32));
  try { return Buffer.concat([Buffer.from("TGBOOT01"), profileKey, presentation, encodedVideo]); }
  finally { profileKey.fill(0); }
}
