"use strict";

const fs = require("node:fs");
const { builtinModules } = require("node:module");
const path = require("node:path");

const BUILTIN_MODULES = new Set(
  builtinModules.flatMap((name) => {
    const bare = name.replace(/^node:/, "");
    return [bare, `node:${bare}`];
  }),
);
BUILTIN_MODULES.add("electron");

const IMPORT_PATTERN =
  /(?:require\s*\(|\bimport\s*\(|\b(?:import|from)\s+)['"]([^.'"\/][^'"]*)['"]/g;

function packageNameFromSpecifier(specifier) {
  if (specifier.startsWith("@")) {
    const parts = specifier.split("/");
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
  }
  return specifier.split("/")[0];
}

function findPackageDir(fromDir, name) {
  if (!fs.existsSync(fromDir)) return null;
  let current = fs.realpathSync(fromDir);
  while (true) {
    const candidate = path.join(current, "node_modules", name);
    if (fs.existsSync(path.join(candidate, "package.json"))) {
      return fs.realpathSync(candidate);
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function scanRuntimeImports(dir, desktopDir, roots) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      scanRuntimeImports(fullPath, desktopDir, roots);
      continue;
    }
    if (!/\.(?:js|cjs|mjs)$/.test(entry.name) || /\.test\./.test(entry.name)) {
      continue;
    }
    const source = fs.readFileSync(fullPath, "utf8");
    for (const match of source.matchAll(IMPORT_PATTERN)) {
      const specifier = match[1];
      if (BUILTIN_MODULES.has(specifier)) continue;
      const pkgName = packageNameFromSpecifier(specifier);
      if (BUILTIN_MODULES.has(pkgName)) continue;
      if (findPackageDir(desktopDir, pkgName)) {
        roots.add(pkgName);
      }
    }
  }
}

function collectDependencyClosure(desktopDir, rootNames) {
  const visitedDirs = new Set();
  const packageNames = new Set();
  const queue = [];

  for (const name of rootNames) {
    const dir = findPackageDir(desktopDir, name);
    if (dir) queue.push([name, dir]);
  }

  while (queue.length > 0) {
    const [name, dir] = queue.pop();
    if (visitedDirs.has(dir)) continue;
    visitedDirs.add(dir);
    packageNames.add(name);

    const manifest = JSON.parse(
      fs.readFileSync(path.join(dir, "package.json"), "utf8"),
    );
    const depFields = ["dependencies", "optionalDependencies"];
    for (const field of depFields) {
      for (const depName of Object.keys(manifest[field] || {})) {
        const depDir = findPackageDir(dir, depName);
        if (depDir && !visitedDirs.has(depDir)) {
          queue.push([depName, depDir]);
        }
      }
    }
    for (const peerName of Object.keys(manifest.peerDependencies || {})) {
      if (manifest.peerDependenciesMeta?.[peerName]?.optional === true) {
        continue;
      }
      const peerDir = findPackageDir(dir, peerName);
      if (peerDir && !visitedDirs.has(peerDir)) {
        queue.push([peerName, peerDir]);
      }
    }
  }

  return packageNames;
}

function unusedNodeModulePatterns(desktopDir = path.resolve(__dirname, "..")) {
  const pkg = JSON.parse(
    fs.readFileSync(path.join(desktopDir, "package.json"), "utf8"),
  );
  const electronDistDir = path.join(desktopDir, "electron-dist");
  if (!fs.existsSync(electronDistDir)) {
    throw new Error(
      `Missing compiled Electron directory: ${electronDistDir}. Run pnpm electron:compile first.`,
    );
  }

  const runtimeRoots = new Set();
  scanRuntimeImports(electronDistDir, desktopDir, runtimeRoots);
  scanRuntimeImports(path.join(desktopDir, "shared"), desktopDir, runtimeRoots);

  if (runtimeRoots.size === 0) {
    throw new Error(
      `No runtime npm imports found under ${electronDistDir}; refusing to prune node_modules.`,
    );
  }

  const neededPackages = collectDependencyClosure(desktopDir, runtimeRoots);
  const allProdRoots = [
    ...Object.keys(pkg.dependencies || {}),
    ...Object.keys(pkg.optionalDependencies || {}),
  ];
  const allProdPackages = collectDependencyClosure(desktopDir, allProdRoots);

  const unusedPackages = [...allProdPackages]
    .filter((name) => !neededPackages.has(name))
    .sort();

  return unusedPackages.map((name) => `!node_modules/${name}/**`);
}

function packagedFiles(desktopDir = path.resolve(__dirname, "..")) {
  const pkg = JSON.parse(
    fs.readFileSync(path.join(desktopDir, "package.json"), "utf8"),
  );
  const baseFiles = Array.isArray(pkg.build?.files) ? pkg.build.files : [];
  return [...baseFiles, ...unusedNodeModulePatterns(desktopDir)];
}

module.exports = {
  collectDependencyClosure,
  packagedFiles,
  scanRuntimeImports,
  unusedNodeModulePatterns,
};
