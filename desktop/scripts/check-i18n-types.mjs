import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

// Compare with the working tree, so an intentional uncommitted catalog change
// can pass the same freshness check as a committed one.
const paths = ["src/generated/i18next.d.ts", "src/generated/resources.d.ts"];
const before = paths.map((path) => readFileSync(path));
const result = spawnSync("pnpm", ["i18n:types"], { stdio: "inherit", shell: process.platform === "win32" });
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);
for (let index = 0; index < paths.length; index++) {
  if (!before[index].equals(readFileSync(paths[index]))) {
    console.error(`${paths[index]} was stale. Regenerate localization types before checking.`);
    process.exitCode = 1;
  }
}
