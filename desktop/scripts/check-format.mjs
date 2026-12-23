import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const root = process.cwd();
const scanRoots = ["electron", "scripts", "src"];
const checkedExtensions = new Set([
  ".css",
  ".html",
  ".js",
  ".json",
  ".mjs",
  ".ts",
  ".tsx",
]);
const ignoredRelativePaths = new Set([
  "src/generated/bindings.ts",
  "src/generated/i18next.d.ts",
  "src/generated/resources.d.ts",
]);

function extension(file) {
  const index = file.lastIndexOf(".");
  return index === -1 ? "" : file.slice(index);
}

function collectFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = join(dir, entry.name);
    const rel = relative(root, fullPath);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "electron-dist") {
        return [];
      }
      return collectFiles(fullPath);
    }
    if (!checkedExtensions.has(extension(entry.name))) return [];
    if (ignoredRelativePaths.has(rel)) return [];
    return [fullPath];
  });
}

const failures = [];
for (const rootDir of scanRoots) {
  for (const file of collectFiles(join(root, rootDir))) {
    const rel = relative(root, file);
    const text = readFileSync(file, "utf8");
    if (text.includes("\r")) {
      failures.push(`${rel}: contains CRLF line endings`);
    }
    if (text.length > 0 && !text.endsWith("\n")) {
      failures.push(`${rel}: missing final newline`);
    }
    const lines = text.split("\n");
    lines.forEach((line, index) => {
      if (/[ \t]+$/.test(line)) {
        failures.push(`${rel}:${index + 1}: trailing whitespace`);
      }
    });
  }
}

if (failures.length > 0) {
  console.error(failures.join("\n"));
  process.exit(1);
}
