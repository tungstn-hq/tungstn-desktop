import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

const root = fileURLToPath(new URL("../", import.meta.url));
const manifest = JSON.parse(readFileSync(join(root, "vendor/username-fonts/manifest.json"), "utf8"));
const cssPath = join(root, "src/features/profile/username.module.css");
const css = readFileSync(cssPath, "utf8");
const imports = new Set([...css.matchAll(/url\("([^"]+)"\)/g)].map((match) => resolve(dirname(cssPath), match[1])));
const ids = ["bungee", "bangers", "press_start_2p", "rubik_glitch", "rubik_wet_paint", "creepster", "pirata_one", "pacifico", "audiowide", "righteous", "kalam", "rye", "berkshire_swash", "fredoka", "monoton", "limelight", "lilita_one", "rubik_puddles", "rubik_moonrocks"];
if (JSON.stringify(manifest.map((font) => font.id)) !== JSON.stringify(ids)) throw new Error("Username font catalog does not match manifest");
for (const font of manifest) {
  const directory = join(root, "vendor/username-fonts", font.id);
  const data = readFileSync(join(directory, font.original_filename));
  const notice = readFileSync(join(directory, "OFL.txt"));
  const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
  if (sha(data) !== font.sha256 || data.length !== font.size || sha(notice) !== font.license_sha256) throw new Error(`Username font asset changed: ${font.id}`);
  if (!notice.toString().includes("SIL OPEN FONT LICENSE Version 1.1") || !font.copyright || font.license !== "OFL-1.1") throw new Error(`Missing OFL notice: ${font.id}`);
  if (!imports.has(join(directory, font.original_filename))) throw new Error(`Missing or incorrect fixed font import: ${font.id}`);
}
if (/local\(|https?:|@import/.test(css)) throw new Error("Username stylesheet must only use bundled font sources");
console.log(`Verified ${manifest.length} bundled username fonts and notices.`);
