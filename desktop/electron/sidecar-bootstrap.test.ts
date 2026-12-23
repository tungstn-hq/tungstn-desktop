import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { loadStorageKey, sidecarBootstrapFrame } from "./sidecar-bootstrap";

it("reopens the wrapped key and preserves an unreadable key for recovery", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "tungstn-bootstrap-"));
  const file = path.join(root, "core-storage-key.v1");
  const cipher = {
    encryptString: (value: string) => Buffer.from(value.split("").reverse().join("")),
    decryptString: (value: Buffer) => value.toString().split("").reverse().join(""),
  };
  try {
    const key = loadStorageKey(root, cipher);
    expect(key).toHaveLength(32);
    expect(loadStorageKey(root, cipher)).toEqual(key);
    expect(readFileSync(file).toString()).toBe(cipher.encryptString(key.toString("hex")).toString());
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    writeFileSync(file, "unreadable");
    expect(() => loadStorageKey(root, cipher)).toThrow();
    expect(readFileSync(file, "utf8")).toBe("unreadable");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("writes the binary keys before the first command with fixed widths", () => {
  const data = sidecarBootstrapFrame(Buffer.alloc(32, 1), Buffer.alloc(16, 2), Buffer.alloc(32, 3));
  expect(data.subarray(0, 8).toString()).toBe("TGBOOT01");
  const derived = data.subarray(8, 40);
  expect(derived).not.toEqual(Buffer.alloc(32, 1));
  expect(sidecarBootstrapFrame(Buffer.alloc(32, 1), Buffer.alloc(16), Buffer.alloc(32)).subarray(8, 40)).toEqual(derived);
  expect(sidecarBootstrapFrame(Buffer.alloc(32, 2), Buffer.alloc(16), Buffer.alloc(32)).subarray(8, 40)).not.toEqual(derived);
  expect(data.subarray(40, 56)).toEqual(Buffer.alloc(16, 2));
  expect(data.subarray(56)).toEqual(Buffer.alloc(32, 3));
});
