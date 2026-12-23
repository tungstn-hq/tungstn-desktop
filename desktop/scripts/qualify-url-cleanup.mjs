// Run from desktop with: node scripts/qualify-url-cleanup.mjs
// Builds the real renderer components and tests them in isolated Linux Electron.
import { build } from "vite";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const directory = await mkdtemp(join(tmpdir(), "tungstn-url-qualification-"));
const require = createRequire(import.meta.url);
try {
  const common = {
    configFile: false, root, logLevel: "warn",
    define: { "process.env.NODE_ENV": '"production"', __TUNGSTN_APP_VERSION__: '"fixture"', __TUNGSTN_APP_LICENSE__: '"GPL-3.0-only"', __TUNGSTN_APP_COMMIT__: '"fixture"' },
    resolve: { alias: [
      { find: "@/features/user-info-popover", replacement: "\0qualification-popover" },
      { find: "@", replacement: join(root, "src") },
    ] },
    plugins: [{ name: "qualification-popover", resolveId(id) {
      if (id === "\0qualification-popover") return id;
    }, load(id) {
      if (id === "\0qualification-popover") return "export const useUserInfoPopover = () => ({ open() {} });";
    } }],
  };
  const bundle = await build({ ...common, build: {
    write: false, minify: "oxc", target: "chrome120",
    lib: { entry: join(root, "scripts/fixtures/url-cleanup.jsx"), formats: ["iife"], name: "UrlCleanupQualification" },
  } });
  const chunks = (Array.isArray(bundle) ? bundle[0] : bundle).output.filter((item) => item.type === "chunk");
  if (chunks.length !== 1) throw new Error("Expected one isolated fixture bundle");
  await writeFile(join(directory, "fixture.js"), chunks[0].code);
  const appCss = await readFile(join(root, "src/index.css"), "utf8");
  const editorCss = appCss.match(/^\.composer-editor \{[^}]+\}/m)?.[0];
  if (!editorCss) throw new Error("Production editor styles were not found");
  await writeFile(join(directory, "fixture.css"), editorCss);
  const cleanerBundle = await build({ ...common, build: {
    write: false, minify: "oxc", target: "chrome120",
    lib: { entry: join(root, "src/features/timeline/model/url-cleanup/clean-tracking-url.ts"), formats: ["iife"], name: "Cleaner" },
  } });
  const cleaner = (Array.isArray(cleanerBundle) ? cleanerBundle[0] : cleanerBundle).output.find((item) => item.type === "chunk");
  await writeFile(join(directory, "cleaner.js"), cleaner.code);
  const packages = [...new Set(Object.keys(cleaner.modules).map((id) => id.match(/node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?((?:@[^/]+\/)?[^/]+)/)?.[1]).filter(Boolean))].sort();
  console.log(JSON.stringify({ cleanerBundle: { bytes: Buffer.byteLength(cleaner.code), gzipBytes: gzipSync(cleaner.code).length, modules: Object.keys(cleaner.modules).length, packages } }));
  await writeFile(join(directory, "preload.cjs"), `const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("qualificationNative", { writeClipboardText: (text) => ipcRenderer.invoke("qualification-copy", text) });\n`);
  // This source stays literal: renderer expressions are never shell commands.
  const mainSource = await readFile(join(root, "scripts/fixtures/url-cleanup-electron.cjs"), "utf8");
  await writeFile(join(directory, "main.cjs"), mainSource);
  const exitCode = await new Promise((resolveExit, reject) => {
    const child = spawn(require("electron"), [join(directory, "main.cjs")], { cwd: root, stdio: "inherit", env: { ...process.env, ELECTRON_RUN_AS_NODE: "" } });
    child.once("error", reject);
    child.once("exit", (code) => resolveExit(code ?? 1));
  });
  if (exitCode !== 0) throw new Error(`Electron qualification failed (${exitCode})`);
} finally {
  await rm(directory, { recursive: true, force: true });
}
