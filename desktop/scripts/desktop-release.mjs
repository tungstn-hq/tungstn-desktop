// The builder never uploads. This script promotes verified files from one Actions run.
import assert from "node:assert/strict";
import { createHash, createPrivateKey, sign } from "node:crypto";
import { appendFileSync, createReadStream, existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";
import release from "../shared/desktop-release.cjs";

const { compareVersions, distributionRepo, readManifest, stableVersion, targets, verifyReleaseSignature } = release;
const version = JSON.parse(readFileSync(new URL("../package.json", import.meta.url))).version;
const tag = "v" + version;
const gh = (args, token = process.env.GH_TOKEN) => execFileSync("gh", args, {
  encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, GH_TOKEN: token },
});
const api = (endpoint, ...args) => JSON.parse(gh(["api", endpoint, ...args]));
const root = path.resolve(import.meta.dirname, "../..");

async function digest(file, algorithm, encoding) {
  const hash = createHash(algorithm);
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  return hash.digest(encoding);
}

async function publicJson(repo, resource, optional = false) {
  const response = await fetch("https://api.github.com/repos/" + repo + "/" + resource, {
    headers: { Accept: "application/vnd.github+json" }, signal: AbortSignal.timeout(30000),
  });
  if (optional && response.status === 404) return null;
  assert.ok(response.ok, "Anonymous Releases request failed: " + response.status);
  return response.json();
}

async function checkLatest(repo) {
  const latest = await publicJson(repo, "releases/latest", true);
  if (latest) {
    assert.ok(latest.tag_name.startsWith("v") && compareVersions(version, latest.tag_name.slice(1)) >= 0,
      "A newer stable release already exists");
  }
}

async function preflight(repo) {
  await checkLatest(repo);
  const releases = await publicJson(repo, "releases?per_page=100");
  const asset = releases.flatMap(entry => entry.assets).find(entry => entry.size > 0);
  assert.ok(asset, "Provide an anonymously downloadable bootstrap/previous release asset before building");
  const response = await fetch(asset.browser_download_url, {
    headers: { Range: "bytes=0-0" }, signal: AbortSignal.timeout(30000),
  });
  assert.ok(response.ok && response.body, "Release asset is unavailable anonymously");
  const reader = response.body.getReader();
  try { assert.ok((await reader.read()).value?.length, "Empty release asset"); }
  finally { await reader.cancel(); }
}

export function resolveReleasePrivateKey(env = process.env) {
  const encoded = env.TUNGSTN_RELEASE_PRIVATE_KEY;
  assert.ok(typeof encoded === "string" && encoded.length > 0, "Missing Ed25519 release private key");
  const key = createPrivateKey({ key: Buffer.from(encoded, "base64"), type: "pkcs8", format: "der" });
  assert.equal(key.asymmetricKeyType, "ed25519");
  return key;
}

export function resolveReleaseSigningPublicKey(env = process.env) {
  const encoded = env.TUNGSTN_RELEASE_SIGNING_PUBLIC_KEY
    || env.TUNGSTN_RELEASE_PUBLIC_KEY;
  assert.ok(typeof encoded === "string" && encoded.length > 0, "Missing Ed25519 release public key");
  return encoded;
}

export function signReleaseManifests(dir, privateKey) {
  for (const target of Object.values(targets)) {
    const manifestBytes = readFileSync(path.join(dir, target.manifest));
    writeFileSync(path.join(dir, target.manifest + ".sig"), sign(null, manifestBytes, privateKey));
  }
}

export async function writeChecksums(dir, fileNames, privateKey) {
  const sorted = [...fileNames].sort();
  const lines = [];
  for (const name of sorted) {
    assert.ok(name !== "SHA256SUMS" && name !== "SHA256SUMS.sig", "Unexpected checksum self-reference: " + name);
    const sha256 = await digest(path.join(dir, name), "sha256", "hex");
    lines.push(sha256 + "  " + name);
  }
  const content = Buffer.from(lines.join("\n") + "\n", "utf8");
  writeFileSync(path.join(dir, "SHA256SUMS"), content);
  writeFileSync(path.join(dir, "SHA256SUMS.sig"), sign(null, content, privateKey));
}

export async function verifyChecksums(dir, expectedFiles, publicKey) {
  const checksumBytes = readFileSync(path.join(dir, "SHA256SUMS"));
  const signatureBytes = readFileSync(path.join(dir, "SHA256SUMS.sig"));
  verifyReleaseSignature(checksumBytes, signatureBytes, publicKey);
  const lines = checksumBytes.toString("utf8").trimEnd().split("\n");
  const seen = [];
  for (const line of lines) {
    const match = /^([0-9a-f]{64})  ([^\n]+)$/.exec(line);
    assert.ok(match, "Malformed SHA256SUMS entry: " + line);
    const [, expectedDigest, name] = match;
    seen.push(name);
    assert.equal(await digest(path.join(dir, name), "sha256", "hex"), expectedDigest, "Checksum mismatch: " + name);
  }
  assert.deepEqual(seen, [...expectedFiles].sort(), "SHA256SUMS entries do not match expected release files");
}

export async function validatePackages(dir, releaseTag, publicKey) {
  const expected = new Set();
  for (const [platform, target] of Object.entries(targets)) {
    const signature = readFileSync(path.join(dir, target.manifest + ".sig"));
    const info = readManifest(readFileSync(path.join(dir, target.manifest)), releaseTag, platform, signature, publicKey);
    const [file] = info.files;
    const fullPath = path.join(dir, file.url);
    assert.equal(statSync(fullPath).size, file.size);
    assert.equal(await digest(fullPath, "sha512", "base64"), file.sha512);
    expected.add(file.url);
    expected.add(target.manifest);
    expected.add(target.manifest + ".sig");
    // AppImage embeds its blockmap inside the binary and still records blockMapSize in latest-linux.yml.
    if (platform !== "linux" || existsSync(fullPath + ".blockmap")) {
      expected.add(file.url + ".blockmap");
    }
    if (platform === "darwin") expected.add(file.url.replace(/\.zip$/, ".dmg"));
  }
  for (const name of expected) assert.ok(statSync(path.join(dir, name)).size > 0, name);
  return expected;
}

export function compareAssets(existing, local) {
  for (const file of existing) {
    const digest = local.get(file.name);
    assert.ok(digest && file.state === "uploaded" && file.digest === "sha256:" + digest,
      "Published or draft asset differs: " + file.name + ". Use a new version.");
  }
}

export function verifyBuildReceipts(receipts, listed, run, sourceSha) {
  const artifacts = [];
  for (const [platform, { arch }] of Object.entries(targets)) {
    const name = "desktop-release-" + platform + "-" + arch;
    const receipt = receipts["receipt_" + platform];
    assert.match(receipt, /^[1-9]\d*:[0-9a-f]{64}$/, name);
    const [id, digest] = receipt.split(":");
    const artifact = listed.find(entry => String(entry.id) === id);
    assert.ok(artifact && !artifact.expired, "Unavailable protected build artifact " + id);
    assert.equal(artifact.name, name);
    assert.equal(String(artifact.workflow_run.id), run);
    assert.equal(artifact.workflow_run.head_sha, sourceSha);
    assert.equal(artifact.digest, "sha256:" + digest);
    artifacts.push({ name, id: artifact.id, digest: artifact.digest });
  }
  return artifacts;
}

function verifyBuilds() {
  const source = distributionRepo(process.env.GITHUB_REPOSITORY);
  const run = process.env.GITHUB_RUN_ID;
  const response = gh(["api", "repos/" + source + "/actions/runs/" + run + "/artifacts?per_page=100"], process.env.SOURCE_TOKEN);
  const artifacts = verifyBuildReceipts(JSON.parse(process.env.RELEASE_RECEIPTS), JSON.parse(response).artifacts, run, process.env.GITHUB_SHA);
  appendFileSync(process.env.GITHUB_OUTPUT, "ids=" + artifacts.map(a => a.id).join(",") + "\nartifacts=" + JSON.stringify(artifacts) + "\n");
}

async function promote(repo, dir) {
  const base = "repos/" + repo;
  const source = distributionRepo(process.env.GITHUB_REPOSITORY);
  const sourceSha = process.env.GITHUB_SHA;
  const run = process.env.GITHUB_RUN_ID;
  const artifacts = JSON.parse(process.env.VERIFIED_ARTIFACTS);
  const key = resolveReleasePrivateKey(process.env);
  const signingPublicKey = resolveReleaseSigningPublicKey(process.env);
  signReleaseManifests(dir, key);
  const expected = await validatePackages(dir, tag, signingPublicKey);
  for (const [platform, { arch }] of Object.entries(targets)) {
    const inventory = "sources-and-notices-" + platform + "-" + arch + ".tar.gz";
    expected.add(inventory);
  }
  const sourceName = "Tungstn-" + version + "-source.tar.gz";
  execFileSync("git", ["archive", "--format=tar.gz", "--prefix=Tungstn-" + version + "/", "-o", path.join(dir, sourceName), sourceSha], { cwd: root });
  expected.add(sourceName);
  writeFileSync(path.join(dir, "provenance.json"), JSON.stringify({ repository: source, commit: sourceSha, run, artifacts }, null, 2) + "\n");
  expected.add("provenance.json");
  assert.deepEqual(readdirSync(dir).sort(), [...expected].sort());
  await writeChecksums(dir, expected, key);
  await verifyChecksums(dir, expected, signingPublicKey);
  expected.add("SHA256SUMS");
  expected.add("SHA256SUMS.sig");
  assert.deepEqual(readdirSync(dir).sort(), [...expected].sort());
  const local = new Map();
  for (const name of expected) local.set(name, await digest(path.join(dir, name), "sha256", "hex"));

  assert.equal(api(base + "/immutable-releases").enabled, true, "Enable immutable releases in the distribution repository");
  const matchingRelease = () => JSON.parse(gh(["api", "--paginate", "--slurp", base + "/releases?per_page=100"]))
    .flat().find(entry => entry.tag_name === tag);
  let remote = matchingRelease();
  if (remote) {
    compareAssets(remote.assets, local);
    if (!remote.draft) {
      assert.ok(remote.immutable && !remote.prerelease && remote.assets.length === local.size, "Published release differs");
      return;
    }
  }
  await checkLatest(repo);
  if (!remote) {
    const body = readFileSync(path.join(root, "docs/releases/desktop-updates.md"), "utf8").split("<!-- operations -->")[0];
    const args = ["release", "create", tag, "--repo", repo, "--draft", "--title", "Tungstn " + version, "--notes", body];
    if (source.toLowerCase() === repo.toLowerCase()) args.push("--verify-tag");
    gh(args);
    for (let attempt = 0; attempt < 6 && !remote?.draft; attempt++) {
      if (attempt > 0) await new Promise(resolve => setTimeout(resolve, 2000));
      remote = matchingRelease();
    }
    assert.ok(remote?.draft, "Could not locate the new draft");
  }
  for (const name of local.keys()) {
    if (!remote.assets.some(asset => asset.name === name)) gh(["release", "upload", tag, path.join(dir, name), "--repo", repo]);
  }
  remote = api(base + "/releases/" + remote.id);
  assert.ok(remote.draft && !remote.prerelease && remote.assets.length === local.size);
  compareAssets(remote.assets, local);
  await checkLatest(repo);
  const published = api(base + "/releases/" + remote.id, "--method", "PATCH", "-F", "draft=false", "-f", "make_latest=true");
  assert.ok(published.immutable && !published.draft);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  assert.ok(stableVersion(version) && process.env.GITHUB_REF_NAME === tag, "Release tag must match desktop/package.json");
  if (process.argv[2] === "preflight") await preflight(distributionRepo(process.env.TUNGSTN_RELEASE_REPOSITORY));
  else if (process.argv[2] === "verify-builds") verifyBuilds();
  else if (process.argv[2] === "promote") {
    const dir = path.resolve(process.argv[3]);
    assert.ok(existsSync(dir));
    await promote(distributionRepo(process.env.TUNGSTN_RELEASE_REPOSITORY), dir);
  } else throw new Error("Expected preflight, verify-builds or promote");
}
