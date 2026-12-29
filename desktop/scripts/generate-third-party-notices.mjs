#!/usr/bin/env node
// Generate or verify bundled offline open-source notices under LICENSES/.
//
// Usage:
//   node scripts/generate-third-party-notices.mjs [--check] [--skip-cargo | --cargo-only]
//
// Outputs (all committed under ../LICENSES/ and bundled into packaged builds):
//   - LICENSES/openmpt/LICENSE.txt     Verbatim version, BSD-3-Clause license, and credits
//                                      exported directly by public/chiptune3/libopenmpt.worklet.js.
//   - LICENSES/third-party-npm.json    Cross-platform production npm runtime dependency inventory
//                                      (plus the bundled Electron runtime).
//   - LICENSES/third-party-cargo.json  Cross-platform non-dev Rust crate dependency inventory
//                                      across all five packaged sidecar crates.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const DESKTOP_ROOT = path.resolve(import.meta.dirname, "..");
const REPO_ROOT = path.resolve(DESKTOP_ROOT, "..");
const LICENSES_ROOT = path.join(REPO_ROOT, "LICENSES");

const OPENMPT_OUTPUT = path.join(LICENSES_ROOT, "openmpt", "LICENSE.txt");
const NPM_OUTPUT = path.join(LICENSES_ROOT, "third-party-npm.json");
const CARGO_OUTPUT = path.join(LICENSES_ROOT, "third-party-cargo.json");

const SIDECAR_ROOT_CRATES = new Set([
  "tungstn-node",
  "tungstn-system-helper",
  "tungstn-video-worker",
  "tungstn-video-decode-worker",
  "tungstn-media-presenter-node",
]);

const SUPPORTED_SHARP_TARGETS = [
  { prefix: "@img/sharp-", target: "linux-x64", license: "Apache-2.0", repo: "https://github.com/lovell/sharp" },
  { prefix: "@img/sharp-", target: "darwin-arm64", license: "Apache-2.0", repo: "https://github.com/lovell/sharp" },
  // Windows bundles libvips directly inside @img/sharp-win32-x64 (no separate sharp-libvips-win32-x64 package).
  { prefix: "@img/sharp-", target: "win32-x64", license: "Apache-2.0 AND LGPL-3.0-or-later", repo: "https://github.com/lovell/sharp" },
  { prefix: "@img/sharp-libvips-", target: "linux-x64", license: "LGPL-3.0-or-later", repo: "https://github.com/lovell/sharp-libvips" },
  { prefix: "@img/sharp-libvips-", target: "darwin-arm64", license: "LGPL-3.0-or-later", repo: "https://github.com/lovell/sharp-libvips" },
];

function compareCodePoints(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function sha256Hex(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function readNormalizedCargoLock() {
  return readFileSync(path.join(REPO_ROOT, "Cargo.lock"), "utf8").replace(/\r\n/g, "\n");
}

const SUPPORTED_SHARP_BY_NAME = new Map(
  SUPPORTED_SHARP_TARGETS.map((entry) => [`${entry.prefix}${entry.target}`, entry]),
);

function parseArgs(argv) {
  const args = new Set(argv.slice(2));
  const allowed = new Set(["--check", "--skip-cargo", "--cargo-only"]);
  for (const arg of args) {
    if (!allowed.has(arg)) {
      throw new Error(`Unsupported argument: ${arg}`);
    }
  }
  const skipCargo = args.has("--skip-cargo");
  const cargoOnly = args.has("--cargo-only");
  if (skipCargo && cargoOnly) {
    throw new Error("Cannot combine --skip-cargo and --cargo-only.");
  }
  return {
    check: args.has("--check"),
    skipCargo,
    cargoOnly,
  };
}

function normalizeSpdx(raw) {
  if (typeof raw !== "string") return "UNKNOWN";
  const trimmed = raw.trim();
  if (!trimmed) return "UNKNOWN";
  if (trimmed === "GPL-3.0") return "GPL-3.0-only";
  if (trimmed === "GPL-2.0") return "GPL-2.0-only";
  if (trimmed === "LGPL-3.0") return "LGPL-3.0-only";
  if (trimmed === "LGPL-2.1") return "LGPL-2.1-only";
  if (trimmed === "MPL-2.0+") return "MPL-2.0";
  // Legacy Cargo slash syntax (e.g. "MIT/Apache-2.0" or "Apache-2.0 / MIT") means OR.
  if (trimmed.includes("/") && !trimmed.includes("http")) {
    return trimmed
      .split(/\s*\/\s*/)
      .map((part) => normalizeSpdx(part))
      .join(" OR ");
  }
  return trimmed;
}

function normalizeRepoUrl(raw) {
  if (!raw) return null;
  let value = typeof raw === "string" ? raw : typeof raw.url === "string" ? raw.url : null;
  if (!value) return null;
  value = value.trim();
  if (!value) return null;
  value = value.replace(/^git\+/, "");
  if (value.startsWith("git://github.com/")) {
    value = "https://github.com/" + value.slice("git://github.com/".length);
  } else if (value.startsWith("git@github.com:")) {
    value = "https://github.com/" + value.slice("git@github.com:".length);
  } else if (value.startsWith("ssh://git@github.com/")) {
    value = "https://github.com/" + value.slice("ssh://git@github.com/".length);
  } else if (value.startsWith("github:")) {
    value = "https://github.com/" + value.slice("github:".length);
  } else if (/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(value)) {
    value = `https://github.com/${value}`;
  }
  value = value.replace(/\.git$/, "");
  value = value.replace(/\/+$/, "");
  return /^https?:\/\//i.test(value) ? value : null;
}

function formatAuthor(raw) {
  if (!raw) return null;
  if (typeof raw === "string") {
    const cleaned = raw.trim();
    return cleaned.length > 0 ? cleaned : null;
  }
  if (typeof raw === "object" && typeof raw.name === "string") {
    const name = raw.name.trim();
    return name.length > 0 ? name : null;
  }
  return null;
}

function extractCopyrightFromDir(dir) {
  if (!dir || !existsSync(dir)) return { licenseFile: null, copyright: null };
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return { licenseFile: null, copyright: null };
  }
  const licenseCandidates = entries
    .filter((name) => /^(licen[cs]e|copying|copyright|notice)(\.(txt|md|markdown|mit|apache))?$/i.test(name))
    .sort(compareCodePoints);
  const licenseFile = licenseCandidates[0] ?? null;
  if (!licenseFile) return { licenseFile: null, copyright: null };
  try {
    const text = readFileSync(path.join(dir, licenseFile), "utf8");
    const lines = text
      .split(/\r?\n/)
      .map((line) => line.replace(/^[#*>\s]+/, "").trim())
      .filter((line) => (
        /^Copyright(?:\s+\([cC]\)|\s+©|\s+\d{4}\b|\s+by\b)/u.test(line)
        && !/Free Software Foundation, Inc\./i.test(line)
        && !/\[yyyy\]|<year>|name of copyright owner/i.test(line)
        && !/^\s*Copyright\s+\(c\)\s+holder/i.test(line)
      ));
    const unique = [];
    for (const line of lines) {
      if (!unique.includes(line)) unique.push(line);
      if (unique.length === 2) break;
    }
    return {
      licenseFile,
      copyright: unique.length > 0 ? unique.join("; ").slice(0, 300) : null,
    };
  } catch {
    return { licenseFile, copyright: null };
  }
}

async function generateOpenMptNotice() {
  const workletPath = path.join(DESKTOP_ROOT, "public", "chiptune3", "libopenmpt.worklet.js");
  if (!existsSync(workletPath)) {
    throw new Error(`Missing bundled OpenMPT worklet: ${workletPath}`);
  }
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "tungstn-openmpt-notice-"));
  try {
    const modulePath = path.join(tempDir, "libopenmpt.mjs");
    writeFileSync(modulePath, readFileSync(workletPath));
    const openmpt = await (await import(pathToFileURL(modulePath).href)).default();
    const readString = (name) => {
      const bytes = Buffer.from(`${name}\0`);
      const key = openmpt._malloc(bytes.length);
      openmpt.HEAPU8.set(bytes, key);
      const value = openmpt._openmpt_get_string(key);
      const text = openmpt.UTF8ToString(value);
      openmpt._openmpt_free_string(value);
      openmpt._free(key);
      return text.replace(/\r\n/g, "\n").trim();
    };
    const version = readString("library_version");
    const license = readString("license");
    const credits = readString("credits");
    if (!version || !license || !credits) {
      throw new Error("libopenmpt worklet returned empty metadata");
    }
    const cleanLines = (block) => block.split("\n").map((line) => line.replace(/[ \t]+$/, "")).join("\n");
    return [
      `libopenmpt ${version}`,
      "https://lib.openmpt.org/",
      "License: BSD-3-Clause",
      "",
      "Exported verbatim from desktop/public/chiptune3/libopenmpt.worklet.js.",
      "Bundled via chiptune3 (see desktop/public/chiptune3/LICENSE for the MIT wrapper notice).",
      "",
      "--- License ---",
      cleanLines(license),
      "",
      "--- Credits ---",
      cleanLines(credits),
      "",
    ].join("\n");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

async function generateNpmInventory() {
  const { load: loadYaml } = await import("js-yaml");
  const desktopPkg = JSON.parse(readFileSync(path.join(DESKTOP_ROOT, "package.json"), "utf8"));
  const lockfile = loadYaml(readFileSync(path.join(DESKTOP_ROOT, "pnpm-lock.yaml"), "utf8"));
  const workspaceConfig = loadYaml(readFileSync(path.join(DESKTOP_ROOT, "pnpm-workspace.yaml"), "utf8"));
  const patchedDeps = workspaceConfig?.patchedDependencies ?? {};
  const directDeps = new Set(Object.keys(desktopPkg.dependencies ?? {}));

  const pnpmBin = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
  const tree = JSON.parse(
    execFileSync(pnpmBin, ["list", "--prod", "--depth", "Infinity", "--json"], {
      cwd: DESKTOP_ROOT,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
    }),
  );

  const directDepVersions = new Set(
    Object.entries(tree?.[0]?.dependencies ?? {}).map(([name, dep]) => `${name}@${dep.version}`),
  );
  if (directDepVersions.size !== directDeps.size) {
    throw new Error(`Expected ${directDeps.size} direct npm dependencies, found ${directDepVersions.size}`);
  }

  // Catch desktop/pnpm-lock.yaml drift even when node_modules has not been reinstalled yet.
  const rootImporter = lockfile?.importers?.["."] ?? {};
  const lockDirectDeps = rootImporter.dependencies ?? {};
  for (const [name, dep] of Object.entries(tree?.[0]?.dependencies ?? {})) {
    const lockedVersion = typeof lockDirectDeps[name]?.version === "string"
      ? lockDirectDeps[name].version.split("(")[0]
      : null;
    if (lockedVersion !== dep.version) {
      throw new Error(
        `Installed npm package ${name}@${dep.version} does not match desktop/pnpm-lock.yaml (${lockedVersion ?? "missing"}). Reinstall dependencies and rerun licenses:generate.`,
      );
    }
  }
  const lockedElectron = typeof rootImporter.devDependencies?.electron?.version === "string"
    ? rootImporter.devDependencies.electron.version.split("(")[0]
    : null;

  const installedByKey = new Map();
  const pending = [...tree];
  while (pending.length > 0) {
    const node = pending.pop();
    for (const field of ["dependencies", "optionalDependencies"]) {
      for (const [name, dep] of Object.entries(node?.[field] ?? {})) {
        if (dep?.path && existsSync(dep.path)) {
          installedByKey.set(`${name}@${dep.version}`, { name, version: dep.version, dir: dep.path });
        }
        pending.push(dep);
      }
    }
  }

  // Electron ships as the desktop runtime binary even though desktop/package.json lists it under devDependencies.
  const electronDir = path.join(DESKTOP_ROOT, "node_modules", "electron");
  if (!existsSync(path.join(electronDir, "package.json"))) {
    throw new Error("Missing desktop/node_modules/electron/package.json; install dependencies first.");
  }
  const electronPkg = JSON.parse(readFileSync(path.join(electronDir, "package.json"), "utf8"));
  if (lockedElectron !== electronPkg.version) {
    throw new Error(
      `Installed electron@${electronPkg.version} does not match desktop/pnpm-lock.yaml (${lockedElectron ?? "missing"}). Reinstall dependencies and rerun licenses:generate.`,
    );
  }
  installedByKey.set(`electron@${electronPkg.version}`, {
    name: "electron",
    version: electronPkg.version,
    dir: electronDir,
    forceDirect: true,
    runtimeShell: true,
  });

  const entriesByKey = new Map();

  for (const { name, version, dir, forceDirect, runtimeShell } of installedByKey.values()) {
    if (name.startsWith("@img/sharp-") && !SUPPORTED_SHARP_BY_NAME.has(name)) {
      continue;
    }
    const manifest = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
    const sharpSpec = SUPPORTED_SHARP_BY_NAME.get(name);
    if (sharpSpec) {
      // Cross-check the host's installed sharp package against our cross-platform metadata.
      if (normalizeSpdx(manifest.license) !== sharpSpec.license) {
        throw new Error(`Unexpected license for ${name}: got ${manifest.license}, expected ${sharpSpec.license}`);
      }
      continue;
    }
    const declaredLicense = typeof manifest.license === "string" ? manifest.license.trim() : "";
    const patchKey = `${name}@${version}`;
    const patchPath = typeof patchedDeps[patchKey] === "string"
      ? `desktop/${patchedDeps[patchKey]}`
      : null;
    const repository = normalizeRepoUrl(manifest.repository);
    const rawHomepage = normalizeRepoUrl(manifest.homepage);
    const homepage = rawHomepage && rawHomepage !== repository ? rawHomepage : null;
    const { licenseFile, copyright } = extractCopyrightFromDir(dir);

    entriesByKey.set(patchKey, {
      name,
      version,
      license: normalizeSpdx(declaredLicense),
      direct: Boolean(forceDirect || directDepVersions.has(patchKey)),
      ...(runtimeShell ? { runtimeShell: true } : {}),
      ...(formatAuthor(manifest.author) ? { author: formatAuthor(manifest.author) } : {}),
      ...(copyright ? { copyright } : {}),
      ...(repository ? { repository } : {}),
      ...(homepage ? { homepage } : {}),
      ...(licenseFile ? { licenseFile } : {}),
      ...(patchPath ? { patch: patchPath } : {}),
    });
  }

  // Add all supported desktop target @img/sharp-* packages deterministically so output matches across OSes.
  const sharpPkg = JSON.parse(readFileSync(path.join(DESKTOP_ROOT, "node_modules", "sharp", "package.json"), "utf8"));
  const sharpOptional = sharpPkg.optionalDependencies ?? {};
  const lockPackages = lockfile?.packages ?? {};
  for (const spec of SUPPORTED_SHARP_TARGETS) {
    const name = `${spec.prefix}${spec.target}`;
    const version = sharpOptional[name];
    if (!version) {
      throw new Error(`Missing expected optionalDependency ${name} in sharp/package.json`);
    }
    const lockKey = `${name}@${version}`;
    if (!lockPackages[lockKey]) {
      throw new Error(`Missing lockfile entry ${lockKey} in desktop/pnpm-lock.yaml`);
    }
    entriesByKey.set(lockKey, {
      name,
      version,
      license: spec.license,
      direct: false,
      author: "Lovell Fuller",
      repository: spec.repo,
      platforms: [spec.target],
    });
  }

  const packages = [...entriesByKey.values()].sort((a, b) => (
    compareCodePoints(a.name, b.name) || compareCodePoints(a.version, b.version)
  ));

  // Verify every non-sharp resolved package version is present in desktop/pnpm-lock.yaml.
  for (const pkg of packages) {
    const lockKey = `${pkg.name}@${pkg.version}`;
    if (!lockPackages[lockKey]) {
      throw new Error(
        `Installed npm package ${lockKey} is absent from desktop/pnpm-lock.yaml. Reinstall dependencies and rerun licenses:generate.`,
      );
    }
  }

  return JSON.stringify(
    {
      schemaVersion: 1,
      ecosystem: "npm",
      generator: "desktop/scripts/generate-third-party-notices.mjs",
      packageCount: packages.length,
      directCount: packages.filter((pkg) => pkg.direct).length,
      packages,
    },
    null,
    2,
  ) + "\n";
}

function generateCargoInventory() {
  let metadataRaw;
  try {
    metadataRaw = execFileSync("cargo", ["metadata", "--locked", "--offline", "--format-version", "1"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      maxBuffer: 128 * 1024 * 1024,
    });
  } catch (error) {
    const stderr = typeof error?.stderr === "string" ? error.stderr.trim() : "";
    const detail = stderr ? `\n${stderr}` : "";
    throw new Error(
      `Failed to read offline Cargo metadata. Run 'cargo fetch --locked' to populate cross-target crates in $CARGO_HOME and retry.${detail}`,
    );
  }
  const metadata = JSON.parse(metadataRaw);

  const packagesById = new Map(metadata.packages.map((pkg) => [pkg.id, pkg]));
  const nodesById = new Map(metadata.resolve.nodes.map((node) => [node.id, node]));
  const workspaceMemberIds = new Set(metadata.workspace_members ?? []);

  const directExternalIds = new Set();
  for (const memberId of workspaceMemberIds) {
    const member = packagesById.get(memberId);
    if (!member || member.name === "xtask") continue;
    const node = nodesById.get(memberId);
    for (const dep of node?.deps ?? []) {
      if (dep.dep_kinds.some((kind) => kind.kind !== "dev")) {
        directExternalIds.add(dep.pkg);
      }
    }
  }

  const pending = metadata.packages
    .filter((pkg) => SIDECAR_ROOT_CRATES.has(pkg.name) && pkg.source === null)
    .map((pkg) => pkg.id);
  const seen = new Set();
  while (pending.length > 0) {
    const id = pending.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    const node = nodesById.get(id);
    for (const dep of node?.deps ?? []) {
      if (dep.dep_kinds.some((kind) => kind.kind !== "dev")) {
        pending.push(dep.pkg);
      }
    }
  }

  const patchesDir = path.join(REPO_ROOT, "patches");
  const entries = [];
  for (const id of seen) {
    const pkg = packagesById.get(id);
    if (!pkg) continue;
    const manifestDir = path.dirname(pkg.manifest_path);
    const relFromPatches = path.relative(patchesDir, manifestDir);
    const isVendoredPatch = relFromPatches !== "" && !relFromPatches.startsWith("..") && !path.isAbsolute(relFromPatches);
    if (pkg.source === null && !isVendoredPatch) {
      continue;
    }

    let source;
    if (isVendoredPatch) {
      source = path.relative(REPO_ROOT, manifestDir).split(path.sep).join("/");
    } else if (pkg.source === "registry+https://github.com/rust-lang/crates.io-index") {
      source = "crates.io";
    } else {
      source = pkg.source;
    }

    const repository = normalizeRepoUrl(pkg.repository);
    const rawHomepage = normalizeRepoUrl(pkg.homepage);
    const homepage = rawHomepage && rawHomepage !== repository ? rawHomepage : null;
    const authors = Array.isArray(pkg.authors)
      ? pkg.authors.map((author) => author.trim()).filter(Boolean)
      : [];

    entries.push({
      name: pkg.name,
      version: pkg.version,
      license: normalizeSpdx(pkg.license ?? ""),
      direct: directExternalIds.has(id),
      source,
      ...(authors.length > 0 ? { authors } : {}),
      ...(repository ? { repository } : {}),
      ...(homepage ? { homepage } : {}),
    });
  }

  entries.sort((a, b) => (
    compareCodePoints(a.name, b.name)
    || compareCodePoints(a.version, b.version)
    || compareCodePoints(a.source, b.source)
  ));

  const cargoLockSha256 = sha256Hex(readNormalizedCargoLock());
  const packagesSha256 = sha256Hex(JSON.stringify(entries));

  return JSON.stringify(
    {
      schemaVersion: 1,
      ecosystem: "cargo",
      generator: "desktop/scripts/generate-third-party-notices.mjs",
      cargoLockSha256,
      packagesSha256,
      packageCount: entries.length,
      directCount: entries.filter((pkg) => pkg.direct).length,
      packages: entries,
    },
    null,
    2,
  ) + "\n";
}

function verifyCargoInventoryAgainstLockfile() {
  if (!existsSync(CARGO_OUTPUT)) {
    throw new Error("Missing LICENSES/third-party-cargo.json; run pnpm --dir desktop licenses:generate.");
  }
  const cargoJson = JSON.parse(readFileSync(CARGO_OUTPUT, "utf8"));
  if (!Array.isArray(cargoJson.packages) || cargoJson.packages.length === 0) {
    throw new Error("LICENSES/third-party-cargo.json has no packages.");
  }
  const lockText = readNormalizedCargoLock();
  const actualLockSha = sha256Hex(lockText);
  if (cargoJson.cargoLockSha256 !== actualLockSha) {
    throw new Error(
      "LICENSES/third-party-cargo.json does not match Cargo.lock (checksum mismatch). "
      + "Run pnpm --dir desktop licenses:generate.",
    );
  }
  const actualPackagesSha = sha256Hex(JSON.stringify(cargoJson.packages));
  if (cargoJson.packagesSha256 !== actualPackagesSha) {
    throw new Error(
      "LICENSES/third-party-cargo.json packages checksum mismatch (edited without regenerating). "
      + "Run pnpm --dir desktop licenses:generate.",
    );
  }
  const lockPairs = new Set();
  const blocks = lockText.split(/\n\[\[package\]\]\n/).slice(1);
  for (const block of blocks) {
    const nameMatch = block.match(/^name = "([^"]+)"/m);
    const versionMatch = block.match(/^version = "([^"]+)"/m);
    if (nameMatch && versionMatch) {
      lockPairs.add(`${nameMatch[1]}@${versionMatch[1]}`);
    }
  }
  const stale = cargoJson.packages
    .filter((pkg) => !lockPairs.has(`${pkg.name}@${pkg.version}`))
    .map((pkg) => `${pkg.name}@${pkg.version}`);
  if (stale.length > 0) {
    throw new Error(
      `LICENSES/third-party-cargo.json is out of sync with Cargo.lock (${stale.slice(0, 5).join(", ")}). `
      + "Run pnpm --dir desktop licenses:generate.",
    );
  }
  if (cargoJson.packageCount !== cargoJson.packages.length) {
    throw new Error("LICENSES/third-party-cargo.json packageCount mismatch.");
  }
  if (cargoJson.directCount !== cargoJson.packages.filter((pkg) => pkg.direct === true).length) {
    throw new Error("LICENSES/third-party-cargo.json directCount mismatch.");
  }
}

function writeOrCheck(filePath, expected, check, staleFiles) {
  const rel = path.relative(REPO_ROOT, filePath).split(path.sep).join("/");
  if (check) {
    const actual = existsSync(filePath) ? readFileSync(filePath, "utf8") : null;
    if (actual !== expected) {
      staleFiles.push(rel);
    }
    return;
  }
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, expected, "utf8");
  console.log(`Generated ${rel} (${Buffer.byteLength(expected, "utf8")} bytes)`);
}

async function main() {
  const { check, skipCargo, cargoOnly } = parseArgs(process.argv);
  const staleFiles = [];

  if (!cargoOnly) {
    const openmptText = await generateOpenMptNotice();
    writeOrCheck(OPENMPT_OUTPUT, openmptText, check, staleFiles);

    const npmJson = await generateNpmInventory();
    writeOrCheck(NPM_OUTPUT, npmJson, check, staleFiles);
  }

  if (skipCargo) {
    if (check) {
      verifyCargoInventoryAgainstLockfile();
    }
  } else {
    const cargoJson = generateCargoInventory();
    writeOrCheck(CARGO_OUTPUT, cargoJson, check, staleFiles);
  }

  if (check) {
    if (staleFiles.length > 0) {
      console.error(
        `Bundled third-party notices are out of date:\n  - ${staleFiles.join("\n  - ")}\n`
        + "Regenerate with: pnpm --dir desktop licenses:generate",
      );
      process.exit(1);
    }
    let modeLabel = "OpenMPT + npm + Cargo metadata";
    if (cargoOnly) {
      modeLabel = "Cargo metadata";
    } else if (skipCargo) {
      modeLabel = "OpenMPT + npm + Cargo.lock consistency";
    }
    console.log(`Verified bundled third-party notices (${modeLabel}).`);
  }
}

await main();
