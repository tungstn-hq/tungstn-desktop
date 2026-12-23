import { readFile } from "node:fs/promises";
import type {
  BundledLicenseDocument,
  BundledLicenseEntry,
} from "./bundled-licenses-types";

export type InventoryEcosystem = "npm" | "cargo";

interface InventoryPackageRecord {
  name: string;
  version: string;
  license: string;
  direct: boolean;
  runtimeShell?: boolean;
  author?: string;
  authors?: string[];
  copyright?: string;
  repository?: string;
  homepage?: string;
  licenseFile?: string;
  patch?: string;
  platforms?: string[];
  source?: string;
}

interface ParsedInventory {
  ecosystem: InventoryEcosystem;
  packages: InventoryPackageRecord[];
  byId: Map<string, InventoryPackageRecord>;
}

const NPM_PACKAGE_ID_RE = /^npm:(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*@[0-9][a-zA-Z0-9._+-]*$/;
const CARGO_PACKAGE_ID_RE = /^cargo:[a-zA-Z0-9][a-zA-Z0-9_-]*@[0-9][a-zA-Z0-9._+-]*$/;
const MAX_INVENTORY_ID_LENGTH = 256;
const MAX_SUMMARY_TABLE_CHARS = 512 * 1024;

export const NPM_INVENTORY_SUMMARY_ID = "inventory:npm";
export const CARGO_INVENTORY_SUMMARY_ID = "inventory:cargo";

export function isValidInventoryNoticeId(value: string): boolean {
  if (value === NPM_INVENTORY_SUMMARY_ID || value === CARGO_INVENTORY_SUMMARY_ID) {
    return true;
  }
  if (value.length > MAX_INVENTORY_ID_LENGTH || value.includes("..") || value.includes("\\") || value.includes("\0")) {
    return false;
  }
  return NPM_PACKAGE_ID_RE.test(value) || CARGO_PACKAGE_ID_RE.test(value);
}

export function inventoryEcosystemForId(id: string): InventoryEcosystem | null {
  if (id === NPM_INVENTORY_SUMMARY_ID || id.startsWith("npm:")) return "npm";
  if (id === CARGO_INVENTORY_SUMMARY_ID || id.startsWith("cargo:")) return "cargo";
  return null;
}

export function makeInventoryPackageId(ecosystem: InventoryEcosystem, name: string, version: string): string {
  return `${ecosystem}:${name}@${version}`;
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function asOptionalStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return items.length > 0 ? items : undefined;
}

function asOptionalHttpUrl(value: unknown): string | undefined {
  const raw = asOptionalString(value);
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

export async function loadParsedInventory(
  ecosystem: InventoryEcosystem,
  filePath: string | null,
): Promise<ParsedInventory | null> {
  if (!filePath) return null;
  try {
    const parsed: unknown = JSON.parse(await readFile(filePath, "utf8"));
    if (typeof parsed !== "object" || parsed === null) return null;
    const record = parsed as Record<string, unknown>;
    if (!Array.isArray(record.packages)) return null;

    const packages: InventoryPackageRecord[] = [];
    const byId = new Map<string, InventoryPackageRecord>();
    for (const item of record.packages) {
      if (typeof item !== "object" || item === null) continue;
      const raw = item as Record<string, unknown>;
      const name = asOptionalString(raw.name);
      const version = asOptionalString(raw.version);
      const license = asOptionalString(raw.license);
      if (!name || !version || !license) continue;
      const id = makeInventoryPackageId(ecosystem, name, version);
      if (!isValidInventoryNoticeId(id)) continue;

      const pkg: InventoryPackageRecord = {
        name,
        version,
        license,
        direct: raw.direct === true,
        ...(raw.runtimeShell === true ? { runtimeShell: true } : {}),
        ...(asOptionalString(raw.author) ? { author: asOptionalString(raw.author) } : {}),
        ...(asOptionalStringArray(raw.authors) ? { authors: asOptionalStringArray(raw.authors) } : {}),
        ...(asOptionalString(raw.copyright) ? { copyright: asOptionalString(raw.copyright) } : {}),
        ...(asOptionalHttpUrl(raw.repository) ? { repository: asOptionalHttpUrl(raw.repository) } : {}),
        ...(asOptionalHttpUrl(raw.homepage) ? { homepage: asOptionalHttpUrl(raw.homepage) } : {}),
        ...(asOptionalString(raw.licenseFile) ? { licenseFile: asOptionalString(raw.licenseFile) } : {}),
        ...(asOptionalString(raw.patch) ? { patch: asOptionalString(raw.patch) } : {}),
        ...(asOptionalStringArray(raw.platforms) ? { platforms: asOptionalStringArray(raw.platforms) } : {}),
        ...(asOptionalString(raw.source) ? { source: asOptionalString(raw.source) } : {}),
      };
      packages.push(pkg);
      byId.set(id, pkg);
    }
    return { ecosystem, packages, byId };
  } catch {
    return null;
  }
}

function inventoryRelPath(ecosystem: InventoryEcosystem): string {
  return ecosystem === "npm"
    ? "LICENSES/third-party-npm.json"
    : "LICENSES/third-party-cargo.json";
}

function summarizePackage(ecosystem: InventoryEcosystem, pkg: InventoryPackageRecord): string {
  const parts: string[] = [];
  if (pkg.runtimeShell) {
    parts.push("Bundled desktop runtime");
  } else if (pkg.direct) {
    parts.push("Direct runtime dependency");
  } else {
    parts.push("Transitive dependency");
  }
  if (pkg.platforms && pkg.platforms.length > 0) {
    parts.push(`targets: ${pkg.platforms.join(", ")}`);
  }
  if (pkg.patch) {
    parts.push("locally patched");
  } else if (ecosystem === "cargo" && pkg.source?.startsWith("patches/")) {
    parts.push("locally vendored");
  } else if (ecosystem === "cargo" && pkg.source?.startsWith("git+")) {
    parts.push("pinned git fork");
  }
  const attribution = pkg.copyright ?? pkg.author ?? pkg.authors?.[0];
  if (attribution) {
    parts.push(attribution);
  }
  return parts.join(" · ");
}

function referencedLicenseTexts(license: string): string[] {
  const refs: string[] = [];
  if (/\bGPL-3\.0\b/i.test(license)) refs.push("LICENSE (GNU General Public License v3.0)");
  if (/\bLGPL-3\.0\b/i.test(license)) refs.push("LICENSES/LGPL-3.0-or-later.txt (GNU Lesser General Public License v3.0)");
  if (/\bGPL-2\.0\b/i.test(license)) refs.push("LICENSES/exiv2/COPYING (GNU General Public License v2.0)");
  if (/\bApache-2\.0\b/i.test(license)) refs.push("LICENSES/Apache-2.0.txt (Apache License 2.0)");
  return refs;
}

function formatSummaryEntry(inventory: ParsedInventory): BundledLicenseEntry {
  const isNpm = inventory.ecosystem === "npm";
  const directCount = inventory.packages.filter((pkg) => pkg.direct).length;
  return {
    id: isNpm ? NPM_INVENTORY_SUMMARY_ID : CARGO_INVENTORY_SUMMARY_ID,
    title: isNpm
      ? "Complete npm Runtime Dependency Inventory"
      : "Complete Rust Crate Dependency Inventory",
    category: inventory.ecosystem,
    license: "Multiple",
    path: inventoryRelPath(inventory.ecosystem),
    summary: isNpm
      ? `All ${inventory.packages.length} bundled npm runtime packages (${directCount} direct including Electron, ${inventory.packages.length - directCount} transitive).`
      : `All ${inventory.packages.length} non-dev Rust crates across packaged desktop sidecars (${directCount} direct, ${inventory.packages.length - directCount} transitive; Linux, macOS, and Windows).`,
    available: true,
    direct: true,
  };
}

function resolvePackagePath(relPath: string, pkg: InventoryPackageRecord): string {
  if (pkg.patch) return pkg.patch;
  if (pkg.source?.startsWith("patches/")) return pkg.source;
  return `${relPath}#${pkg.name}@${pkg.version}`;
}

function formatPackageScopeShort(pkg: InventoryPackageRecord): string {
  if (pkg.runtimeShell) return "runtime";
  if (pkg.direct) return "direct";
  return "transitive";
}

function formatPackageScopeLabel(pkg: InventoryPackageRecord): string {
  if (pkg.runtimeShell) return "Bundled desktop runtime shell";
  if (pkg.direct) return "Direct runtime dependency";
  return "Transitive runtime dependency";
}

function formatPackageSummaryExtra(pkg: InventoryPackageRecord): string {
  if (pkg.patch) return ` [patched: ${pkg.patch}]`;
  if (pkg.source && pkg.source !== "crates.io") return ` [${pkg.source}]`;
  if (pkg.platforms && pkg.platforms.length > 0) return ` [${pkg.platforms.join(", ")}]`;
  return "";
}

function asOptionalHttpsUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

export function buildInventoryEntries(inventory: ParsedInventory): BundledLicenseEntry[] {
  const relPath = inventoryRelPath(inventory.ecosystem);
  const entries: BundledLicenseEntry[] = [formatSummaryEntry(inventory)];
  for (const pkg of inventory.packages) {
    const clickableRepo = asOptionalHttpsUrl(pkg.repository);
    entries.push({
      id: makeInventoryPackageId(inventory.ecosystem, pkg.name, pkg.version),
      title: pkg.name,
      category: inventory.ecosystem,
      license: pkg.license,
      path: resolvePackagePath(relPath, pkg),
      summary: summarizePackage(inventory.ecosystem, pkg),
      available: true,
      version: pkg.version,
      direct: pkg.direct,
      ...(clickableRepo ? { repository: clickableRepo } : {}),
    });
  }
  return entries;
}

export function buildInventoryDocument(
  id: string,
  inventory: ParsedInventory,
): BundledLicenseDocument | null {
  if (id === NPM_INVENTORY_SUMMARY_ID || id === CARGO_INVENTORY_SUMMARY_ID) {
    const entry = formatSummaryEntry(inventory);
    const header = [
      entry.title,
      `Source manifest: ${entry.path}`,
      entry.summary,
      "",
      "Regenerate with: pnpm --dir desktop licenses:generate",
      "Full upstream package sources and verbatim license files ship in the companion release archive (sources-and-notices-<platform>-<arch>.tar.gz).",
      "",
      "--- Packages ---",
    ];
    const lines = inventory.packages.map((pkg) => (
      `${pkg.name} ${pkg.version} — ${pkg.license} (${formatPackageScopeShort(pkg)})${formatPackageSummaryExtra(pkg)}`
    ));
    let content = [...header, ...lines].join("\n");
    let truncated = false;
    if (content.length > MAX_SUMMARY_TABLE_CHARS) {
      content = `${content.slice(0, MAX_SUMMARY_TABLE_CHARS)}\n\n… (summary truncated; inspect ${entry.path} for complete JSON inventory)`;
      truncated = true;
    }
    return {
      id: entry.id,
      title: entry.title,
      category: entry.category,
      license: entry.license,
      path: entry.path,
      summary: entry.summary,
      direct: true,
      content,
      ...(truncated ? { truncated: true } : {}),
    };
  }

  const pkg = inventory.byId.get(id);
  if (!pkg) return null;

  const isNpm = inventory.ecosystem === "npm";
  const relPath = inventoryRelPath(inventory.ecosystem);
  const scopeLabel = formatPackageScopeLabel(pkg);

  const lines: string[] = [
    `Package:    ${pkg.name}`,
    `Version:    ${pkg.version}`,
    `Ecosystem:  ${isNpm ? "npm (desktop)" : "Cargo (Rust sidecars)"}`,
    `License:    ${pkg.license}`,
    `Scope:      ${scopeLabel}`,
  ];
  if (pkg.platforms && pkg.platforms.length > 0) {
    lines.push(`Targets:    ${pkg.platforms.join(", ")}`);
  }
  if (pkg.source) {
    lines.push(`Source:     ${pkg.source}`);
  }
  if (pkg.patch) {
    lines.push(`Patch:      ${pkg.patch}`);
  }
  if (pkg.author) {
    lines.push(`Author:     ${pkg.author}`);
  }
  if (pkg.authors && pkg.authors.length > 0) {
    lines.push(`Authors:    ${pkg.authors.join(", ")}`);
  }
  if (pkg.copyright) {
    lines.push(`Copyright:  ${pkg.copyright}`);
  }
  if (pkg.repository) {
    lines.push(`Repository: ${pkg.repository}`);
  }
  if (pkg.homepage) {
    lines.push(`Homepage:   ${pkg.homepage}`);
  }
  if (pkg.licenseFile) {
    lines.push(`Upstream:   ${pkg.licenseFile}`);
  }

  const refs = referencedLicenseTexts(pkg.license);
  if (refs.length > 0) {
    lines.push("", "Bundled full license text in this dialog:");
    for (const ref of refs) {
      lines.push(`  • ${ref}`);
    }
  }

  lines.push(
    "",
    "Complete package source and verbatim upstream license files are included in the release companion archive (sources-and-notices-<platform>-<arch>.tar.gz).",
  );

  const clickableRepo = asOptionalHttpsUrl(pkg.repository);
  return {
    id,
    title: pkg.name,
    category: inventory.ecosystem,
    license: pkg.license,
    path: resolvePackagePath(relPath, pkg),
    summary: summarizePackage(inventory.ecosystem, pkg),
    version: pkg.version,
    direct: pkg.direct,
    ...(clickableRepo ? { repository: clickableRepo } : {}),
    content: lines.join("\n"),
  };
}
