import { createHash } from "node:crypto";
import { readFile, writeFile, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ADAPTER_VERSION, classifyRules, LICENSE_SOURCE, RULE_SOURCE } from "./url-tracking-rules.mjs";

const vendorDirectory = fileURLToPath(new URL("../vendor/url-tracking/", import.meta.url));
const snapshotName = "adguard-url-tracking.txt";
export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

export function prepareSnapshot(bytes, previousSource, acceptExceptionRemovals = false) {
  if (bytes.length < 50_000 || bytes.length > 2_000_000) throw new Error("Unexpected filter size");
  const source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  if (!/^! Title: AdGuard URL Tracking filter\r?$/m.test(source)) throw new Error("Unexpected filter title");
  const version = source.match(/^! Version: (\d+(?:\.\d+){3})\r?$/m)?.[1];
  const timeUpdated = source.match(/^! TimeUpdated: ([^\r\n]+)\r?$/m)?.[1];
  if (!version || !timeUpdated || !Number.isFinite(Date.parse(timeUpdated))) throw new Error("Invalid filter version/time");
  const next = classifyRules(source);
  const previous = previousSource ? classifyRules(previousSource) : null;
  const removedExceptions = previous?.exceptions.filter((rule) => !next.exceptions.includes(rule)) ?? [];
  if (removedExceptions.length && !acceptExceptionRemovals) {
    throw new Error(`Update removes ${removedExceptions.length} exceptions; review them and rerun with --accept-exception-removals:\n${removedExceptions.join("\n")}`);
  }
  const nextRules = new Set(next.content.trimEnd().split("\n"));
  const previousRules = new Set(previous?.content.trimEnd().split("\n") ?? []);
  return {
    ...next,
    metadata: { source: RULE_SOURCE, version, timeUpdated, sha256: sha256(bytes), bytes: bytes.length, engineVersion: "6.1.0", parserVersion: "4.4.0", adapterVersion: ADAPTER_VERSION },
    changes: {
      added: [...nextRules].filter((rule) => !previousRules.has(rule)),
      removed: [...previousRules].filter((rule) => !nextRules.has(rule)),
      removedExceptions,
    },
  };
}

async function download(url, fetchResource) {
  const response = await fetchResource(url, { signal: AbortSignal.timeout(30_000), redirect: "error" });
  if (!response.ok) throw new Error(`Download failed: HTTP ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length > 2_000_000) throw new Error("Download exceeds size limit");
  return bytes;
}

async function readOptional(path) {
  try { return await readFile(path, "utf8"); } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export async function updateRules({ directory = vendorDirectory, fetchResource = fetch, acceptExceptionRemovals = false } = {}) {
  const previousSource = await readOptional(join(directory, snapshotName));
  const bytes = await download(RULE_SOURCE, fetchResource);
  const snapshot = prepareSnapshot(bytes, previousSource, acceptExceptionRemovals);
  const license = await download(LICENSE_SOURCE, fetchResource);
  if (!new TextDecoder().decode(license).includes("GNU GENERAL PUBLIC LICENSE")) throw new Error("Unexpected upstream license");
  const readme = await readOptional(join(directory, "README.md"));
  await mkdir(dirname(directory), { recursive: true });
  const staging = await mkdtemp(join(dirname(directory), ".url-tracking-update-"));
  const backup = `${staging}-previous`;
  let movedPrevious = false;
  try {
    const artifacts = {
      [snapshotName]: bytes,
      "metadata.json": `${JSON.stringify(snapshot.metadata, null, 2)}\n`,
      "coverage.json": `${JSON.stringify(snapshot.report, null, 2)}\n`,
      "supported-rules.txt": snapshot.content,
      LICENSE: license,
      ...(readme ? { "README.md": readme } : {}),
    };
    for (const [name, content] of Object.entries(artifacts)) await writeFile(join(staging, name), content);
    try { await rename(directory, backup); movedPrevious = true; } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    try { await rename(staging, directory); } catch (error) {
      if (movedPrevious) await rename(backup, directory);
      throw error;
    }
    if (movedPrevious) await rm(backup, { recursive: true });
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  return snapshot;
}

export async function checkRules(directory = vendorDirectory) {
  const bytes = await readFile(join(directory, snapshotName));
  const snapshot = prepareSnapshot(bytes, null);
  for (const [name, expected] of [
    ["metadata.json", `${JSON.stringify(snapshot.metadata, null, 2)}\n`],
    ["coverage.json", `${JSON.stringify(snapshot.report, null, 2)}\n`],
    ["supported-rules.txt", snapshot.content],
  ]) {
    if (await readFile(join(directory, name), "utf8") !== expected) throw new Error(`${name} is not reproducible from the committed snapshot`);
  }
  return snapshot;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const check = process.argv.includes("--check");
  const result = check
    ? await checkRules()
    : await updateRules({ acceptExceptionRemovals: process.argv.includes("--accept-exception-removals") });
  console.log(JSON.stringify({ metadata: result.metadata, selectedRules: result.report.selectedRules, exceptions: result.report.exceptions, exclusions: result.report.reasons, ...(!check ? { changes: result.changes } : {}) }, null, 2));
}
