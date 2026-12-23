import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const {
  packagedFiles,
  unusedNodeModulePatterns,
} = require("./packaged-files.cjs");

const tempDirs = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function writeJson(filePath, value) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(value, null, 2) + "\n", "utf8");
}

function writeText(filePath, text) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, text, "utf8");
}

describe("packaged-files", () => {
  it("excludes renderer-only packages while preserving Electron runtime closures and shared transitive deps", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "tungstn-packaged-files-"));
    tempDirs.push(dir);

    writeJson(path.join(dir, "package.json"), {
      name: "fixture-desktop",
      dependencies: {
        "main-pkg": "1.0.0",
        "renderer-pkg": "1.0.0",
      },
      build: {
        files: ["dist/**/*", "!dist/mac{,-*}{,/**/*}", "electron-dist/**/*"],
      },
    });

    writeText(
      path.join(dir, "electron-dist/main.js"),
      'const m = require("main-pkg");\n',
    );
    writeText(
      path.join(dir, "electron-dist/main.test.js"),
      'const r = require("renderer-pkg");\n',
    );
    writeText(
      path.join(dir, "shared/helper.cjs"),
      'const s = require("shared-util");\n',
    );

    writeJson(path.join(dir, "node_modules/main-pkg/package.json"), {
      name: "main-pkg",
      dependencies: { "shared-dep": "1.0.0" },
      peerDependencies: { "required-peer": "1.0.0", "optional-peer": "1.0.0" },
      peerDependenciesMeta: { "optional-peer": { optional: true } },
    });
    writeJson(path.join(dir, "node_modules/shared-dep/package.json"), {
      name: "shared-dep",
    });
    writeJson(path.join(dir, "node_modules/shared-util/package.json"), {
      name: "shared-util",
    });
    writeJson(path.join(dir, "node_modules/required-peer/package.json"), {
      name: "required-peer",
    });
    writeJson(path.join(dir, "node_modules/optional-peer/package.json"), {
      name: "optional-peer",
    });
    writeJson(path.join(dir, "node_modules/renderer-pkg/package.json"), {
      name: "renderer-pkg",
      dependencies: {
        "shared-dep": "1.0.0",
        "renderer-transitive": "1.0.0",
      },
    });
    writeJson(path.join(dir, "node_modules/renderer-transitive/package.json"), {
      name: "renderer-transitive",
    });

    const excludes = unusedNodeModulePatterns(dir);
    expect(excludes).toEqual([
      "!node_modules/renderer-pkg/**",
      "!node_modules/renderer-transitive/**",
    ]);

    const files = packagedFiles(dir);
    expect(files).toEqual([
      "dist/**/*",
      "!dist/mac{,-*}{,/**/*}",
      "electron-dist/**/*",
      "!node_modules/renderer-pkg/**",
      "!node_modules/renderer-transitive/**",
    ]);
  });

  it("throws when electron-dist has not been compiled yet", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "tungstn-packaged-missing-"));
    tempDirs.push(dir);
    writeJson(path.join(dir, "package.json"), { name: "fixture", dependencies: {} });

    expect(() => unusedNodeModulePatterns(dir)).toThrow(/electron:compile/);
  });

  it("preserves Tungstn Electron runtime dependencies and disables local macOS hardenedRuntime", () => {
    const desktopDir = path.resolve(import.meta.dirname, "..");
    const pkg = JSON.parse(readFileSync(path.join(desktopDir, "package.json"), "utf8"));
    expect(pkg.build.mac.hardenedRuntime).toBe(false);
    expect(pkg.build.files).toContain("!dist/mac{,-*}{,/**/*}");
    expect(pkg.build.files).toContain("!dist/*-unpacked{,/**/*}");
    expect(pkg.build.files).toContain("!electron-dist/**/*.test.*");
    expect(pkg.build.files).toContain("!**/*.map");

    const excludes = new Set(unusedNodeModulePatterns(desktopDir));
    for (const required of [
      "electron-updater",
      "i18next",
      "js-yaml",
      "mime",
      "sharp",
      "@img/colour",
    ]) {
      expect(excludes.has(`!node_modules/${required}/**`)).toBe(false);
    }
    for (const rendererOnly of [
      "react",
      "react-dom",
      "lucide-react",
      "@emoji-mart/data",
      "livekit-client",
    ]) {
      expect(excludes.has(`!node_modules/${rendererOnly}/**`)).toBe(true);
    }
  });
});
