const { readFileSync, existsSync, readdirSync } = require("node:fs");
const { join } = require("node:path");
const { createHash } = require("node:crypto");
const { createRequire } = require("node:module");

function selectPackagedFontEntries(entries) {
  return entries
    .filter((file) => /^\/?dist\/assets\/.*\.ttf$/.test(file.replaceAll("\\", "/")))
    .map((file) => file.replace(/^[/\\]+/, ""));
}

// afterPack runs for Windows, Linux, and macOS, before signing/publishing.
async function checkUsernameFonts(context) {
  const resources = context.electronPlatformName === "darwin"
    ? join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, "Contents", "Resources")
    : join(context.appOutDir, "resources");
  const root = join(__dirname, "../vendor/username-fonts");
  const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
  const archive = join(resources, "app.asar");
  let binaries;
  if (existsSync(archive)) {
    const builderRequire = createRequire(require.resolve("electron-builder"));
    const asar = createRequire(builderRequire.resolve("app-builder-lib"))("@electron/asar");
    binaries = selectPackagedFontEntries(asar.listPackage(archive))
      .map((file) => asar.extractFile(archive, file));
  } else {
    const assets = join(resources, "app/dist/assets");
    binaries = readdirSync(assets).filter((file) => file.endsWith(".ttf")).map((file) => readFileSync(join(assets, file)));
  }
  const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
  const packagedManifest = readFileSync(join(resources, "licenses/username-fonts/manifest.json"));
  if (sha(packagedManifest) !== sha(readFileSync(join(root, "manifest.json")))) throw new Error("Packaged username font manifest is missing or modified");
  const hashes = new Set(binaries.map(sha));
  for (const font of manifest) {
    if (!hashes.has(font.sha256)) throw new Error(`Packaged font missing or modified: ${font.id}`);
    const notice = readFileSync(join(resources, "licenses/username-fonts", font.id, "OFL.txt"));
    if (sha(notice) !== font.license_sha256) throw new Error(`Packaged font notice missing or modified: ${font.id}`);
  }
}

checkUsernameFonts.selectPackagedFontEntries = selectPackagedFontEntries;
module.exports = checkUsernameFonts;
