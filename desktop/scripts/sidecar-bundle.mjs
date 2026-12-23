#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { join } from "node:path";

if (process.platform !== "darwin") {
  process.exit(0);
}

const result = spawnSync(
  process.execPath,
  [
    join(import.meta.dirname, "macos-sidecar-bundle.mjs"),
    ...process.argv.slice(2),
  ],
  {
    cwd: process.cwd(),
    stdio: "inherit",
  },
);

if (result.error) {
  throw result.error;
}

process.exit(result.status ?? 0);
