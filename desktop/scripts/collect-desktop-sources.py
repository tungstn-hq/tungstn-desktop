"""Attach locked third-party inputs and their notices to the matching platform package."""
import argparse
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parents[2]
DESKTOP = ROOT / "desktop"
PINS = DESKTOP / "scripts/desktop-source-inputs.json"
CACHE = ROOT / "target/desktop-source-downloads"


def command(*args, cwd=ROOT):
    return subprocess.check_output(args, cwd=cwd, encoding="utf-8")


def native_packages():
    host = next(line.removeprefix("host: ") for line in command("rustc", "-vV").splitlines() if line.startswith("host: "))
    metadata = json.loads(command("cargo", "metadata", "--locked", "--format-version", "1", "--filter-platform", host))
    packages = {p["id"]: p for p in metadata["packages"]}
    nodes = {n["id"]: n for n in metadata["resolve"]["nodes"]}
    roots = {"tungstn-node", "tungstn-system-helper", "tungstn-video-worker", "tungstn-video-decode-worker", "tungstn-media-presenter-node"}
    pending = [p["id"] for p in packages.values() if p["name"] in roots and p["source"] is None]
    seen = set()
    while pending:
        key = pending.pop()
        if key in seen:
            continue
        seen.add(key)
        for dep in nodes[key]["deps"]:
            if any(kind["kind"] != "dev" for kind in dep["dep_kinds"]):
                pending.append(dep["pkg"])
    inputs = []
    for key in sorted(seen):
        package = packages[key]
        if package["source"] is None:
            directory = Path(package["manifest_path"]).parent
            if not directory.is_relative_to(ROOT / "patches"):
                continue
            package = {**package, "source": directory.relative_to(ROOT).as_posix()}
        inputs.append(package)
    return inputs


def npm_packages():
    tree = json.loads(command(shutil.which("pnpm"), "list", "--prod", "--depth", "Infinity", "--json", cwd=DESKTOP))
    found = {}
    pending = list(tree)
    while pending:
        node = pending.pop()
        for field in ("dependencies", "optionalDependencies"):
            for name, dep in node.get(field, {}).items():
                if dep.get("path") and Path(dep["path"]).is_dir():
                    found[(name, dep["version"])] = dep
                pending.append(dep)
    return sorted(found.items())


def source_file(info):
    if any(part in {".git", "node_modules"} for part in Path(info.name).parts):
        return None
    return info


def write_member(bundle, name, data):
    info = tarfile.TarInfo(name)
    info.size = len(data)
    bundle.addfile(info, io.BytesIO(data))


def webrtc_pin():
    inputs = json.loads(PINS.read_text(encoding="utf-8"))
    item, = (entry for entry in inputs if entry.get("webrtcPlatform") == sys.platform)
    directory = item["name"].removeprefix("webrtc-").removesuffix(".zip")
    return directory, item


def webrtc_input(tools):
    directory, item = webrtc_pin()
    native = tools.verified_archive(item["url"], CACHE / item["name"], item["sha256"])
    return native, directory, item


def stage_webrtc(destination, env_file, tools, reuse_staged=False):
    directory, item = webrtc_pin()
    # Cargo tracks LK_CUSTOM_WEBRTC, but it does not track changes inside the external static library.
    target_root = destination / item["sha256"]
    staged_dir = target_root / directory
    stamp = target_root / ".staged-sha256"
    if (
        reuse_staged
        and stamp.is_file()
        and stamp.read_text(encoding="utf-8").strip() == item["sha256"]
        and (staged_dir / "webrtc.ninja").is_file()
    ):
        with env_file.open("a", encoding="utf-8") as out:
            out.write("LK_CUSTOM_WEBRTC=" + str(staged_dir.resolve()) + "\n")
        return

    native = tools.verified_archive(item["url"], CACHE / item["name"], item["sha256"])
    if target_root.exists():
        shutil.rmtree(target_root)
    target_root.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(native) as archive:
        archive.extractall(target_root)
    stamp.write_text(item["sha256"] + "\n", encoding="utf-8")
    if reuse_staged:
        native.unlink(missing_ok=True)
    with env_file.open("a", encoding="utf-8") as out:
        out.write("LK_CUSTOM_WEBRTC=" + str(staged_dir.resolve()) + "\n")


def tar_content_sha256(path):
    """Hash a gzip tar's logical entries and file bytes, ignoring non-deterministic archive timestamps."""
    digest = hashlib.sha256()
    with tarfile.open(path, "r:gz") as archive:
        for member in sorted(archive.getmembers(), key=lambda entry: entry.name):
            digest.update(
                member.name.encode("utf-8")
                + b"\0"
                + member.type
                + b"\0"
                + member.linkname.encode("utf-8")
                + b"\0"
            )
            if member.isfile():
                extracted = archive.extractfile(member)
                assert extracted is not None
                file_hash = hashlib.sha256()
                size = 0
                while chunk := extracted.read(65536):
                    size += len(chunk)
                    file_hash.update(chunk)
                digest.update(str(size).encode("ascii") + b"\0" + file_hash.digest())
    return digest.hexdigest()


def verified_tar_content_archive(url, cached_path, content_digest, tools):
    """Verify dynamic Gitiles tarballs by their deterministic decompressed member tree."""
    if cached_path.exists() and tar_content_sha256(cached_path) == content_digest:
        return cached_path
    cached_path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="source-download-", dir=cached_path.parent) as temporary:
        downloaded = Path(temporary) / cached_path.name
        tools.download_to_path(url, downloaded, timeout=120)
        if tar_content_sha256(downloaded) != content_digest:
            raise SystemExit(f"Archive content checksum mismatch: {url}")
        downloaded.replace(cached_path)
    return cached_path


def add_upstream_inputs(bundle, tools, npm_versions):
    # npm ships compiled AdGuard bundles and platform-specific libvips binaries. Preserve
    # their upstream sources, build recipes and the exact patches used by sharp-libvips.
    bundle.add(PINS, "upstream/inputs.json")
    inputs = json.loads(PINS.read_text(encoding="utf-8"))
    sharp = json.loads((DESKTOP / "node_modules/sharp/package.json").read_text(encoding="utf-8"))
    electron = json.loads((DESKTOP / "node_modules/electron/package.json").read_text(encoding="utf-8"))
    required = {"electron-" + electron["version"] + ".tar.gz", "sharp-" + sharp["version"] + ".tar.gz",
                "sharp-libvips-" + sharp["optionalDependencies"]["@img/sharp-libvips-linux-x64"] + ".tar.gz"}
    for package in ["tsurlfilter", "scriptlets"]:
        versions = [v for name, v in npm_versions if name == "@adguard/" + package]
        if not versions:
            raise ValueError("Missing npm dependency " + package)
        required.update(package + "-" + v + ".tar.gz" for v in versions)
    if not required.issubset(item["name"] for item in inputs):
        raise ValueError("Update the upstream source pins to match the installed package versions")
    for item in inputs:
        if "webrtcPlatform" in item:
            continue
        name = item["name"]
        if "contentSha256" in item:
            file = verified_tar_content_archive(item["url"], CACHE / name, item["contentSha256"], tools)
        else:
            file = tools.verified_archive(item["url"], CACHE / name, item["sha256"])
        if name.startswith("chiptune3-"):
            with tarfile.open(file) as chiptune:
                installed = (DESKTOP / "public/chiptune3/libopenmpt.worklet.js").read_bytes()
                if chiptune.extractfile("package/libopenmpt.worklet.js").read() != installed:
                    raise ValueError("Update the OpenMPT sources for the bundled worklet")
        if name.startswith("tsurlfilter-"):
            with tarfile.open(file) as source:
                directory = source.getmembers()[0].name
                for required in ["packages/tsurlfilter/src/index.ts", "packages/tsurlfilter/package.json", "pnpm-lock.yaml"]:
                    if not source.getmember(directory + "/" + required).isfile():
                        raise ValueError("Incomplete tsurlfilter source " + required)
                source_package = json.load(source.extractfile(directory + "/packages/tsurlfilter/package.json"))
                installed = json.loads((DESKTOP / "node_modules/@adguard/tsurlfilter/package.json").read_text(encoding="utf-8"))
                source_version = source_package.get("version")
                if source_version is None:
                    # tsurlfilter >= 6.1.0 stamps package.json version at publish time rather than in git.
                    changelog = source.extractfile(directory + "/packages/tsurlfilter/CHANGELOG.md").read().decode("utf-8")
                    match = re.search(r"^## \[(\d+\.\d+\.\d+)\]", changelog, re.MULTILINE)
                    source_version = match.group(1) if match else None
                if source_version != installed["version"]:
                    raise ValueError("Update the pinned tsurlfilter sources for this release")
        bundle.add(file, "upstream/" + name)
    native, directory, item = webrtc_input(tools)
    with zipfile.ZipFile(native) as archive:
        for name in ["LICENSE.md", "args.gn", "webrtc.ninja", "desktop_capture.ninja"]:
            write_member(bundle, "webrtc/" + name, archive.read(directory + "/" + name))
    write_member(bundle, "webrtc/input.json", json.dumps(item, indent=2).encode())


def collect(notices, output, tools):
    inventory = []
    git_sources = set()
    with tarfile.open(output, "w:gz", compresslevel=4) as bundle:
        bundle.add(notices, arcname="notices")
        for index, pkg in enumerate(native_packages()):
            destination = f"cargo/{index}-{pkg['name']}-{pkg['version']}"
            package = Path(pkg["manifest_path"]).parent
            bundle.add(package, destination, filter=source_file)
            if pkg["source"].startswith("git+") and pkg["source"] not in git_sources:
                revision = pkg["source"].rsplit("#", 1)[1]
                # Individual crate directories omit workspace manifests, shared licenses and build scripts.
                with tempfile.TemporaryDirectory() as tmp:
                    archive = Path(tmp) / "workspace.tar.gz"
                    subprocess.run([
                        "git",
                        "-c", "filter.lfs.smudge=",
                        "-c", "filter.lfs.process=",
                        "-c", "filter.lfs.required=false",
                        "archive", "--format=tar.gz", "--output", str(archive), revision,
                    ], cwd=command("git", "rev-parse", "--show-toplevel", cwd=package).strip(), check=True)
                    bundle.add(archive, "cargo/workspaces/" + revision + ".tar.gz")
                git_sources.add(pkg["source"])
            inventory.append({"package": pkg["name"], "version": pkg["version"], "source": pkg["source"],
                              "license": pkg.get("license"), "directory": destination})
        npm = npm_packages()
        for (name, version), pkg in npm:
            directory = Path(pkg["path"])
            destination = f"npm/{name}/{version}"
            manifest = json.loads((directory / "package.json").read_text(encoding="utf-8"))
            bundle.add(directory.resolve(), destination, filter=source_file)
            inventory.append({"package": name, "version": version, "source": pkg.get("resolved"),
                              "license": manifest.get("license"), "directory": destination})
        # Reuse the pinned Exiv2 source and verification used by the macOS build.
        add_upstream_inputs(bundle, tools, [key for key, _ in npm])
        filename = f"exiv2-{tools.VERSION}-source.tar.gz"
        archive = tools.verified_archive(f"https://github.com/Exiv2/exiv2/archive/refs/tags/v{tools.VERSION}.tar.gz",
                                        CACHE / filename, tools.SOURCE_SHA256)
        bundle.add(archive, "native/" + filename)
        write_member(bundle, "inventory.json", json.dumps(inventory, indent=2, sort_keys=True).encode())


def main(argv=None):
    args = list(sys.argv[1:] if argv is None else argv)
    spec = importlib.util.spec_from_file_location("image_tools", DESKTOP / "scripts/stage-image-tools.py")
    tools = importlib.util.module_from_spec(spec)
    sys.dont_write_bytecode = True
    spec.loader.exec_module(tools)
    if args and args[0] == "stage-webrtc":
        parser = argparse.ArgumentParser(prog="collect-desktop-sources.py stage-webrtc")
        parser.add_argument(
            "--reuse-staged",
            action="store_true",
            help="Reuse an already staged WebRTC directory when its SHA-256 stamp matches.",
        )
        parser.add_argument("destination", type=Path)
        parser.add_argument("env_file", type=Path)
        parsed = parser.parse_args(args[1:])
        stage_webrtc(parsed.destination, parsed.env_file, tools, reuse_staged=parsed.reuse_staged)
    else:
        parser = argparse.ArgumentParser(prog="collect-desktop-sources.py")
        parser.add_argument("notices", type=Path)
        parser.add_argument("output", type=Path)
        parsed = parser.parse_args(args)
        collect(parsed.notices, parsed.output, tools)


if __name__ == "__main__":
    main()
