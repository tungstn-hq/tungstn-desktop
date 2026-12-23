import { build } from "vite";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";

const directory = await mkdtemp(join(tmpdir(), "tungstn-username-qualification-"));
await build({
  define: { "import.meta.env.DEV": "true" },
  resolve: { alias: { "react-dom/client": "react-dom/profiling" } },
  build: { outDir: join(directory, "renderer"), emptyOutDir: true, rollupOptions: { input: resolve("scripts/username-style-fixture.html") } },
});
const require = createRequire(import.meta.url);
const child = spawn(process.execPath, [require.resolve("electron/cli"), "scripts/qualify-username-styles-electron.cjs"], { env: { ...process.env, TUNGSTN_USERNAME_QUALIFICATION: directory }, stdio: "inherit" });
const result = await new Promise((resolveExit, reject) => { child.once("error", reject); child.once("exit", resolveExit); });
if (result !== 0) throw new Error(`Username qualification failed: ${result}`);
console.log(`Username qualification artifacts: ${directory}`);
