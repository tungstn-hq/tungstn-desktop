import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename, dirname, extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, "../..");

const formatScanPrefixes = ["desktop/electron/", "desktop/scripts/", "desktop/src/"];
const formatExtensions = new Set([
  ".css",
  ".html",
  ".js",
  ".json",
  ".mjs",
  ".ts",
  ".tsx",
]);
const ignoredFormatPaths = new Set([
  "desktop/src/generated/bindings.ts",
  "desktop/src/generated/i18next.d.ts",
  "desktop/src/generated/resources.d.ts",
]);
const scriptExtensions = new Set([
  ".cjs",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".mts",
  ".ts",
  ".tsx",
]);

function readStagedPaths() {
  if (process.argv.length > 2) {
    return process.argv.slice(2).filter(Boolean);
  }
  const raw = readFileSync(0, "utf8");
  return raw.split("\0").filter(Boolean);
}

function readStagedBlob(repoRelPath) {
  return execFileSync("git", ["show", `:${repoRelPath}`], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
}

function shouldCheckFormat(repoRelPath, ext) {
  if (!formatExtensions.has(ext)) return false;
  if (ignoredFormatPaths.has(repoRelPath)) return false;
  return formatScanPrefixes.some((prefix) => repoRelPath.startsWith(prefix));
}

function checkFormat(repoRelPath, text, failures) {
  if (text.includes("\r")) {
    failures.push(`${repoRelPath}: contains CRLF line endings`);
  }
  if (text.length > 0 && !text.endsWith("\n")) {
    failures.push(`${repoRelPath}: missing final newline`);
  }
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index++) {
    if (/[ \t]+$/.test(lines[index])) {
      failures.push(`${repoRelPath}:${index + 1}: trailing whitespace`);
    }
  }
}

function checkJson(repoRelPath, text, failures) {
  if (/^tsconfig(\..+)?\.json$/i.test(basename(repoRelPath))) {
    const parsed = ts.parseConfigFileTextToJson(repoRelPath, text);
    if (parsed.error) {
      const msg = ts.flattenDiagnosticMessageText(parsed.error.messageText, "\n");
      failures.push(`${repoRelPath}: JSONC syntax error: ${msg}`);
    }
    return;
  }
  try {
    JSON.parse(text);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    failures.push(`${repoRelPath}: invalid JSON: ${message}`);
  }
}

function scriptKindFor(ext) {
  switch (ext) {
    case ".tsx":
      return ts.ScriptKind.TSX;
    case ".jsx":
      return ts.ScriptKind.JSX;
    case ".js":
    case ".mjs":
    case ".cjs":
      return ts.ScriptKind.JS;
    default:
      return ts.ScriptKind.TS;
  }
}

function checkScriptSyntax(repoRelPath, ext, text, failures) {
  const sourceFile = ts.createSourceFile(
    repoRelPath,
    text,
    ts.ScriptTarget.Latest,
    false,
    scriptKindFor(ext),
  );
  const options = {
    allowJs: true,
    jsx: ts.JsxEmit.Preserve,
    noLib: true,
    target: ts.ScriptTarget.ESNext,
  };
  const host = {
    fileExists: (fileName) => fileName === repoRelPath,
    getCanonicalFileName: (fileName) => fileName,
    getCurrentDirectory: () => "",
    getDefaultLibFileName: () => "lib.d.ts",
    getNewLine: () => "\n",
    getSourceFile: (fileName) => (fileName === repoRelPath ? sourceFile : undefined),
    readFile: (fileName) => (fileName === repoRelPath ? text : undefined),
    useCaseSensitiveFileNames: () => true,
    writeFile: () => {},
  };
  const program = ts.createProgram([repoRelPath], options, host);
  for (const diagnostic of program.getSyntacticDiagnostics(sourceFile)) {
    const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n");
    if (diagnostic.file && diagnostic.start != null) {
      const { line, character } = diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start);
      failures.push(`${repoRelPath}:${line + 1}:${character + 1}: TS${diagnostic.code}: ${message}`);
    } else {
      failures.push(`${repoRelPath}: TS${diagnostic.code}: ${message}`);
    }
  }
}

const failures = [];
for (const repoRelPath of readStagedPaths()) {
  if (!repoRelPath.startsWith("desktop/")) continue;
  const ext = extname(repoRelPath).toLowerCase();
  const checkFmt = shouldCheckFormat(repoRelPath, ext);
  const checkJsTs = scriptExtensions.has(ext);
  const checkJsonFile = ext === ".json";
  if (!checkFmt && !checkJsTs && !checkJsonFile) continue;

  const text = readStagedBlob(repoRelPath);
  if (checkFmt) checkFormat(repoRelPath, text, failures);
  if (checkJsonFile) checkJson(repoRelPath, text, failures);
  if (checkJsTs) checkScriptSyntax(repoRelPath, ext, text, failures);
}

if (failures.length > 0) {
  console.error(failures.join("\n"));
  process.exit(1);
}
