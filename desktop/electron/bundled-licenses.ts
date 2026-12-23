import { createReadStream } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import {
  repoOrLicenses,
  STATIC_NOTICES,
  type ResolvedCandidate,
  type ResolvedRoots,
  type StaticNoticeDefinition,
} from "./bundled-license-catalog";
import {
  buildInventoryDocument,
  buildInventoryEntries,
  inventoryEcosystemForId,
  isValidInventoryNoticeId,
  loadParsedInventory,
  type InventoryEcosystem,
} from "./bundled-license-inventories";
import type {
  BundledLicenseDocument,
  BundledLicenseEntry,
} from "./bundled-licenses-types";

export interface BundledLicenseLocatorOptions {
  isPackaged: boolean;
  resourcesPath: string;
  appPath: string;
  electronDir?: string;
  repoRoot?: string;
  execPath?: string;
}

interface UsernameFontDefinition {
  id: UsernameFontId;
  family: string;
}

interface ParsedFontManifestEntry {
  id: UsernameFontId;
  family: string;
  copyright: string | null;
}

const MAX_PLAIN_TEXT_BYTES = 512 * 1024;
const MAX_ELECTRON_LICENSE_BYTES = 16 * 1024;
const MAX_CHROMIUM_COMPONENTS_LISTED = 200;
const MAX_CHROMIUM_SUMMARY_CHARS = 32_000;
const CHROMIUM_NOTICE_ID = "electron-chromium";

export const ALLOWED_USERNAME_FONTS = [
  { id: "bungee", family: "Bungee" },
  { id: "bangers", family: "Bangers" },
  { id: "press_start_2p", family: "Pixelify Sans" },
  { id: "rubik_glitch", family: "Rubik Glitch" },
  { id: "rubik_wet_paint", family: "Rubik Wet Paint" },
  { id: "creepster", family: "Creepster" },
  { id: "pirata_one", family: "Pirata One" },
  { id: "pacifico", family: "Pacifico" },
  { id: "audiowide", family: "Audiowide" },
  { id: "righteous", family: "Righteous" },
  { id: "kalam", family: "Kalam" },
  { id: "rye", family: "Rye" },
  { id: "berkshire_swash", family: "Berkshire Swash" },
  { id: "fredoka", family: "Fredoka" },
  { id: "monoton", family: "Monoton" },
  { id: "limelight", family: "Limelight" },
  { id: "lilita_one", family: "Lilita One" },
  { id: "rubik_puddles", family: "Rubik Puddles" },
  { id: "rubik_moonrocks", family: "Rubik Moonrocks" },
] as const;

export type UsernameFontId = (typeof ALLOWED_USERNAME_FONTS)[number]["id"];

const USERNAME_FONT_BY_ID = new Map<string, UsernameFontDefinition>(
  ALLOWED_USERNAME_FONTS.map((font) => [font.id, font]),
);

const STATIC_NOTICE_BY_ID = new Map<string, StaticNoticeDefinition>(
  STATIC_NOTICES.map((notice) => [notice.id, notice]),
);

const ALLOWED_STATIC_AND_FONT_IDS = new Set<string>([
  ...STATIC_NOTICES.map((notice) => notice.id),
  ...ALLOWED_USERNAME_FONTS.map((font) => `font:${font.id}`),
  CHROMIUM_NOTICE_ID,
]);

export function isAllowedBundledLicenseId(value: unknown): value is string {
  if (typeof value !== "string") return false;
  return ALLOWED_STATIC_AND_FONT_IDS.has(value) || isValidInventoryNoticeId(value);
}

function resolveRoots(options: BundledLicenseLocatorOptions): ResolvedRoots {
  const electronDir = options.electronDir ?? __dirname;
  const desktopRoot = options.repoRoot
    ? path.join(options.repoRoot, "desktop")
    : path.resolve(electronDir, "..");
  const repoRoot = options.repoRoot ?? path.resolve(desktopRoot, "..");
  const resourcesPath = path.resolve(options.resourcesPath);
  return {
    isPackaged: options.isPackaged,
    resourcesPath,
    licensesRoot: path.join(resourcesPath, "licenses"),
    appPath: path.resolve(options.appPath),
    electronDir: path.resolve(electronDir),
    desktopRoot,
    repoRoot,
    execDir: options.execPath ? path.dirname(path.resolve(options.execPath)) : null,
  };
}

function isPathInsideRoot(rootDir: string, candidatePath: string): boolean {
  const rel = path.relative(rootDir, candidatePath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function usesAsarPath(targetPath: string): boolean {
  return targetPath.split(path.sep).some((segment) => segment.endsWith(".asar"));
}

async function resolveVerifiedFile(candidate: ResolvedCandidate): Promise<string | null> {
  const normalizedRoot = path.resolve(candidate.rootDir);
  const normalizedFile = path.resolve(candidate.filePath);
  if (!isPathInsideRoot(normalizedRoot, normalizedFile)) return null;

  try {
    const fileStats = await stat(normalizedFile);
    if (!fileStats.isFile()) return null;
    if (usesAsarPath(normalizedFile)) return normalizedFile;
    const [realRoot, realFile] = await Promise.all([
      realpath(normalizedRoot),
      realpath(normalizedFile),
    ]);
    return isPathInsideRoot(realRoot, realFile) ? realFile : null;
  } catch {
    return null;
  }
}

async function resolveFirstExisting(candidates: readonly ResolvedCandidate[]): Promise<string | null> {
  for (const candidate of candidates) {
    const verified = await resolveVerifiedFile(candidate);
    if (verified) return verified;
  }
  return null;
}

function getInventoryCandidates(ecosystem: InventoryEcosystem, roots: ResolvedRoots): ResolvedCandidate[] {
  const filename = ecosystem === "npm" ? "third-party-npm.json" : "third-party-cargo.json";
  return repoOrLicenses(["LICENSES", filename], ["LICENSES", filename])(roots);
}

function getUsernameFontsRoot(roots: ResolvedRoots): string {
  return roots.isPackaged
    ? path.join(roots.licensesRoot, "username-fonts")
    : path.join(roots.desktopRoot, "vendor", "username-fonts");
}

function extractFontCopyrightParagraph(rawCopyright: unknown): string | null {
  if (typeof rawCopyright !== "string") return null;
  // Preserve multi-line copyright notices including ", with Reserved Font Name(s) ..." on line 2,
  // stopping before the blank line separating the OFL preamble boilerplate.
  const paragraphs = rawCopyright.trim().split(/\r?\n\s*\r?\n/);
  for (const paragraph of paragraphs) {
    const normalized = paragraph
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .join(" ");
    if (normalized.length > 0) return normalized;
  }
  return null;
}

async function loadFontManifestMetadata(
  roots: ResolvedRoots,
): Promise<Map<UsernameFontId, ParsedFontManifestEntry>> {
  const result = new Map<UsernameFontId, ParsedFontManifestEntry>();
  const fontsRoot = getUsernameFontsRoot(roots);
  const manifestPath = await resolveVerifiedFile({
    filePath: path.join(fontsRoot, "manifest.json"),
    rootDir: fontsRoot,
  });
  if (!manifestPath) return result;

  try {
    const parsed: unknown = JSON.parse(await readFile(manifestPath, "utf8"));
    if (!Array.isArray(parsed)) return result;
    for (const item of parsed) {
      if (typeof item !== "object" || item === null) continue;
      const record = item as Record<string, unknown>;
      if (typeof record.id !== "string" || !USERNAME_FONT_BY_ID.has(record.id)) continue;
      const fontId = record.id as UsernameFontId;
      const family = typeof record.family === "string" && record.family.trim().length > 0
        ? record.family.trim()
        : USERNAME_FONT_BY_ID.get(fontId)!.family;
      const copyright = extractFontCopyrightParagraph(record.copyright);
      result.set(fontId, { id: fontId, family, copyright });
    }
  } catch {
    return result;
  }
  return result;
}

function buildFontEntryMetadata(
  font: UsernameFontDefinition,
  manifestEntry: ParsedFontManifestEntry | undefined,
): Omit<BundledLicenseEntry, "available"> {
  const family = manifestEntry?.family ?? font.family;
  const summary = manifestEntry?.copyright
    ? `SIL Open Font License 1.1 notice for the ${family} username font. ${manifestEntry.copyright}`
    : `SIL Open Font License 1.1 notice for the ${family} username font.`;
  return {
    id: `font:${font.id}`,
    title: family,
    category: "fonts",
    license: "OFL-1.1",
    path: `username-fonts/${font.id}/OFL.txt`,
    summary,
  };
}

function getChromiumCandidates(roots: ResolvedRoots): ResolvedCandidate[] {
  if (!roots.isPackaged) {
    const candidates: ResolvedCandidate[] = [];
    if (roots.execDir) {
      candidates.push({
        filePath: path.join(roots.execDir, "LICENSES.chromium.html"),
        rootDir: roots.execDir,
      });
    }
    const devElectronDist = path.join(roots.desktopRoot, "node_modules", "electron", "dist");
    candidates.push({
      filePath: path.join(devElectronDist, "LICENSES.chromium.html"),
      rootDir: devElectronDist,
    });
    return candidates;
  }
  const parentDir = path.dirname(roots.resourcesPath);
  const macFrameworkResources = path.resolve(
    roots.resourcesPath,
    "..",
    "Frameworks",
    "Electron Framework.framework",
    "Resources",
  );
  return [
    { filePath: path.join(roots.resourcesPath, "LICENSES.chromium.html"), rootDir: roots.resourcesPath },
    { filePath: path.join(parentDir, "LICENSES.chromium.html"), rootDir: parentDir },
    { filePath: path.join(roots.licensesRoot, "LICENSES.chromium.html"), rootDir: roots.licensesRoot },
    { filePath: path.join(macFrameworkResources, "LICENSES.chromium.html"), rootDir: macFrameworkResources },
  ];
}

function decodeHtmlEntities(input: string): string {
  return input
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", "\"")
    .replaceAll("&#39;", "'")
    .replaceAll("&#x27;", "'")
    .replaceAll("&apos;", "'")
    .replaceAll("<", "")
    .replaceAll(">", "")
    .trim();
}

function formatByteSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} bytes`;
}

async function readOptionalElectronLicense(chromiumFilePath: string): Promise<string | null> {
  const dir = path.dirname(chromiumFilePath);
  for (const filename of ["LICENSE.electron.txt", "LICENSE"]) {
    const verified = await resolveVerifiedFile({ filePath: path.join(dir, filename), rootDir: dir });
    if (!verified) continue;
    try {
      const info = await stat(verified);
      if (info.size === 0 || info.size > MAX_ELECTRON_LICENSE_BYTES) continue;
      const text = (await readFile(verified, "utf8")).trim();
      if (text.includes("Electron")) return text;
    } catch {
      continue;
    }
  }
  return null;
}

async function extractChromiumComponentTitles(
  filePath: string,
): Promise<{ totalComponents: number; titles: string[] }> {
  const seen = new Set<string>();
  const titles: string[] = [];
  let totalComponents = 0;
  let leftover = "";
  const titleRegex = /<span\s+class="title">([^<]+)<\/span>/gi;

  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(filePath, { encoding: "utf8", highWaterMark: 256 * 1024 });
    stream.on("data", (chunk: string | Buffer) => {
      const text = leftover + (typeof chunk === "string" ? chunk : chunk.toString("utf8"));
      titleRegex.lastIndex = 0;
      let lastMatchEnd = 0;
      let match: RegExpExecArray | null = titleRegex.exec(text);
      while (match !== null) {
        lastMatchEnd = titleRegex.lastIndex;
        const decoded = match[1] ? decodeHtmlEntities(match[1]) : "";
        if (decoded.length > 0 && !seen.has(decoded)) {
          seen.add(decoded);
          totalComponents += 1;
          if (titles.length < MAX_CHROMIUM_COMPONENTS_LISTED) titles.push(decoded);
        }
        match = titleRegex.exec(text);
      }
      const tail = text.slice(Math.max(lastMatchEnd, text.length - 1024));
      let spanOffset = -1;
      for (const spanMatch of tail.matchAll(/<span/gi)) {
        if (spanMatch.index !== undefined) spanOffset = spanMatch.index;
      }
      if (spanOffset >= 0) {
        leftover = tail.slice(spanOffset);
      } else {
        const openOffset = tail.lastIndexOf("<");
        leftover = openOffset >= 0 && tail.length - openOffset < "<span".length
          ? tail.slice(openOffset)
          : "";
      }
    });
    stream.on("error", reject);
    stream.on("end", () => resolve());
  });

  return { totalComponents, titles };
}

async function buildChromiumSummaryDocument(filePath: string): Promise<BundledLicenseDocument> {
  const info = await stat(filePath);
  const [{ totalComponents, titles }, electronLicense] = await Promise.all([
    extractChromiumComponentTitles(filePath),
    readOptionalElectronLicense(filePath),
  ]);

  const sections: string[] = [
    "Electron & Chromium Open-Source Notices (Plain-Text Summary)",
    "",
    `Bundled Chromium notice archive: LICENSES.chromium.html (${formatByteSize(info.size)})`,
    `Extracted Chromium third-party components: ${totalComponents}`,
    "",
    "To keep the settings dialog responsive, the multi-megabyte raw HTML archive is summarized below rather than rendered inline. The complete verbatim LICENSES.chromium.html file accompanies this packaged Electron runtime.",
  ];

  if (electronLicense) sections.push("", "--- Electron License ---", electronLicense);
  if (titles.length > 0) {
    sections.push("", "--- Included Chromium Components (Summary) ---");
    for (const title of titles) sections.push(`• ${title}`);
    const omittedCount = totalComponents - titles.length;
    if (omittedCount > 0) {
      sections.push("", `… and ${omittedCount} additional components listed in LICENSES.chromium.html.`);
    }
  }

  let content = sections.join("\n");
  let truncated = totalComponents > titles.length || info.size > content.length;
  if (content.length > MAX_CHROMIUM_SUMMARY_CHARS) {
    content = `${content.slice(0, MAX_CHROMIUM_SUMMARY_CHARS)}\n\n… (summary truncated; see LICENSES.chromium.html for complete notices)`;
    truncated = true;
  }

  return {
    id: CHROMIUM_NOTICE_ID,
    title: "Electron & Chromium Third-Party Notices",
    category: "runtime",
    license: "Multiple",
    path: "LICENSES.chromium.html",
    summary: `Electron (MIT) license and plain-text summary of bundled Chromium third-party notices (${formatByteSize(info.size)}).`,
    content,
    truncated,
  };
}

async function readBoundedPlainText(filePath: string): Promise<{ content: string; truncated: boolean }> {
  const info = await stat(filePath);
  if (info.size <= MAX_PLAIN_TEXT_BYTES) {
    return { content: await readFile(filePath, "utf8"), truncated: false };
  }
  const chunks: Buffer[] = [];
  let bytesRead = 0;
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(filePath, { start: 0, end: MAX_PLAIN_TEXT_BYTES - 1 });
    stream.on("data", (chunk: string | Buffer) => {
      const buffer = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      bytesRead += buffer.byteLength;
      chunks.push(buffer);
    });
    stream.on("error", reject);
    stream.on("end", () => resolve());
  });
  return {
    content: `${Buffer.concat(chunks, bytesRead).toString("utf8")}\n\n… (truncated at ${formatByteSize(MAX_PLAIN_TEXT_BYTES)})`,
    truncated: true,
  };
}

export async function listBundledLicenses(
  options: BundledLicenseLocatorOptions,
): Promise<BundledLicenseEntry[]> {
  const roots = resolveRoots(options);
  const fontsRoot = getUsernameFontsRoot(roots);
  const [manifestMetadata, chromiumPath, npmInventoryPath, cargoInventoryPath] = await Promise.all([
    loadFontManifestMetadata(roots),
    resolveFirstExisting(getChromiumCandidates(roots)),
    resolveFirstExisting(getInventoryCandidates("npm", roots)),
    resolveFirstExisting(getInventoryCandidates("cargo", roots)),
  ]);

  const [staticEntries, fontEntries, npmInventory, cargoInventory] = await Promise.all([
    Promise.all(
      STATIC_NOTICES.map(async (notice): Promise<BundledLicenseEntry> => ({
        id: notice.id,
        title: notice.title,
        category: notice.category,
        license: notice.license,
        path: notice.path,
        summary: notice.summary,
        available: (await resolveFirstExisting(notice.resolveCandidates(roots))) !== null,
      })),
    ),
    Promise.all(
      ALLOWED_USERNAME_FONTS.map(async (font): Promise<BundledLicenseEntry> => ({
        ...buildFontEntryMetadata(font, manifestMetadata.get(font.id)),
        available: (await resolveVerifiedFile({
          filePath: path.join(fontsRoot, font.id, "OFL.txt"),
          rootDir: fontsRoot,
        })) !== null,
      })),
    ),
    loadParsedInventory("npm", npmInventoryPath),
    loadParsedInventory("cargo", cargoInventoryPath),
  ]);

  const entries: BundledLicenseEntry[] = [
    ...staticEntries,
    ...fontEntries,
    ...(npmInventory ? buildInventoryEntries(npmInventory) : []),
    ...(cargoInventory ? buildInventoryEntries(cargoInventory) : []),
  ];

  if (chromiumPath) {
    let sizeLabel = "";
    try {
      sizeLabel = ` (${formatByteSize((await stat(chromiumPath)).size)})`;
    } catch {
      sizeLabel = "";
    }
    entries.push({
      id: CHROMIUM_NOTICE_ID,
      title: "Electron & Chromium Third-Party Notices",
      category: "runtime",
      license: "Multiple",
      path: "LICENSES.chromium.html",
      summary: `Electron (MIT) license and plain-text summary of bundled Chromium third-party notices${sizeLabel}.`,
      available: true,
    });
  }
  return entries;
}

export async function readBundledLicense(
  rawId: unknown,
  options: BundledLicenseLocatorOptions,
): Promise<BundledLicenseDocument> {
  if (!isAllowedBundledLicenseId(rawId)) {
    throw new Error("Unknown bundled license notice");
  }
  const roots = resolveRoots(options);

  if (rawId === CHROMIUM_NOTICE_ID) {
    const chromiumPath = await resolveFirstExisting(getChromiumCandidates(roots));
    if (!chromiumPath) throw new Error("Bundled Chromium license notice is not available in this build");
    return buildChromiumSummaryDocument(chromiumPath);
  }

  const staticNotice = STATIC_NOTICE_BY_ID.get(rawId);
  if (staticNotice) {
    const filePath = await resolveFirstExisting(staticNotice.resolveCandidates(roots));
    if (!filePath) throw new Error(`Bundled license notice is unavailable: ${staticNotice.id}`);
    const { content, truncated } = await readBoundedPlainText(filePath);
    return {
      id: staticNotice.id,
      title: staticNotice.title,
      category: staticNotice.category,
      license: staticNotice.license,
      path: staticNotice.path,
      summary: staticNotice.summary,
      content,
      ...(truncated ? { truncated: true } : {}),
    };
  }

  const ecosystem = inventoryEcosystemForId(rawId);
  if (ecosystem) {
    const inventoryPath = await resolveFirstExisting(getInventoryCandidates(ecosystem, roots));
    const inventory = await loadParsedInventory(ecosystem, inventoryPath);
    const document = inventory ? buildInventoryDocument(rawId, inventory) : null;
    if (!document) throw new Error("Unknown bundled license notice");
    return document;
  }

  const fontId = rawId.startsWith("font:") ? rawId.slice("font:".length) : "";
  const font = USERNAME_FONT_BY_ID.get(fontId);
  if (!font) throw new Error("Unknown bundled license notice");

  const fontsRoot = getUsernameFontsRoot(roots);
  const [filePath, manifestMetadata] = await Promise.all([
    resolveVerifiedFile({ filePath: path.join(fontsRoot, font.id, "OFL.txt"), rootDir: fontsRoot }),
    loadFontManifestMetadata(roots),
  ]);
  if (!filePath) throw new Error(`Bundled font license notice is unavailable: ${font.id}`);
  const { content, truncated } = await readBoundedPlainText(filePath);
  return {
    ...buildFontEntryMetadata(font, manifestMetadata.get(font.id)),
    content,
    ...(truncated ? { truncated: true } : {}),
  };
}
