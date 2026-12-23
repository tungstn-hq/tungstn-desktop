#!/usr/bin/env python3
"""Audit the encoder worker's private Mach-O dependencies without executing it."""
import argparse
import hashlib
import json
import plistlib
from pathlib import Path
import re
import subprocess

ROOT = Path(__file__).resolve().parents[2]
SOURCE_HASH = "8155bdaf6640bfcec206d543a152832d1737a225eb64edf7d9e4f912f0f04bac"
PRIVATE = {"libavcodec.62.dylib", "libavutil.60.dylib"}


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def command(*arguments):
    return subprocess.check_output(arguments, text=True)


def dependencies(path):
    return [line.strip().split(" (", 1)[0]
            for line in command("otool", "-L", str(path)).splitlines()[1:]]


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def signing_metadata(path):
    result = subprocess.run(["codesign", "-d", "--verbose=4", str(path)],
                            capture_output=True, text=True, check=True)
    metadata = result.stdout + result.stderr
    flags = re.search(r"flags=0x([0-9a-f]+)", metadata)
    team = re.search(r"^TeamIdentifier=(.+)$", metadata, re.M)
    require(flags is not None, f"Missing signature flags: {path}")
    return int(flags.group(1), 16), team.group(1) if team else None


DEV_WORKER_ALLOWED_ENTITLEMENTS = frozenset({
    "com.apple.security.cs.allow-jit",
    "com.apple.security.cs.disable-library-validation",
    "com.apple.security.device.audio-input",
    "com.apple.security.device.camera",
})


def audit_bundle_signing(worker, libraries, release):
    flags, team = signing_metadata(worker)
    require(flags & 0x10000, "Bundled worker must retain hardened runtime")
    result = subprocess.run(["codesign", "-d", "--entitlements", "-", "--xml", str(worker)],
                            capture_output=True, check=True)
    entitlements = plistlib.loads(result.stdout) if result.stdout.strip() else {}
    if entitlements.get("com.apple.security.cs.disable-library-validation"):
        require(not release and flags & 0x2,
                "Library-validation exception is restricted to ad-hoc development workers")
        require(
            all(value is True for value in entitlements.values())
            and set(entitlements).issubset(DEV_WORKER_ALLOWED_ENTITLEMENTS),
            "Unexpected development worker entitlements",
        )
        method = "ad-hoc development worker entitlement"
    else:
        require(team not in (None, "not set"),
                "Hardened FFmpeg worker has no Team ID or development library-validation entitlement")
        for library in libraries:
            require(signing_metadata(library)[1] == team,
                    f"Private library Team ID differs from worker: {library.name}")
        method = "matching signing Team IDs"
    for path in [worker, *libraries]:
        subprocess.run(["codesign", "--verify", "--strict", str(path)], check=True)
    return method


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--directory", type=Path, default=ROOT / "target/debug")
    parser.add_argument("--runtime", type=Path)
    parser.add_argument("--sources", type=Path)
    parser.add_argument("--release", action="store_true")
    args = parser.parse_args()
    directory = args.directory.resolve()
    runtime = (args.runtime or directory / "native-video-ffmpeg").resolve()
    sources = (args.sources or runtime).resolve()
    worker = directory / "tungstn-video-worker"
    manifest = json.loads((sources / "build-manifest.json").read_text())
    require(manifest["ffmpeg"] == "8.1.4" and manifest["videotoolbox_encoder_contract"] == 1,
            "Unreviewed FFmpeg version or encoder contract")
    require(manifest["inputs"] == [["https://ffmpeg.org/releases/ffmpeg-8.1.4.tar.xz", "ffmpeg.tar.xz", SOURCE_HASH]],
            "Unreviewed source inputs")
    require(digest(sources / "sources/ffmpeg.tar.xz") == SOURCE_HASH, "Source archive differs from the pinned release")
    require(manifest["patches"] and len(manifest["patches"]) == 1, "Missing encoder patch")
    for name, expected in manifest["patches"]:
        require(name == "patches/ffmpeg-8.1.4-videotoolbox-encoder.patch", "Unexpected patch")
        require(digest(ROOT / name) == expected and digest(sources / "sources" / name) == expected,
                "Patch differs from the build manifest or repository")
    recipe = "build-macos-ffmpeg.py"
    require(digest(ROOT / "desktop/scripts" / recipe) == manifest["recipe_sha256"]
            and digest(sources / "sources" / recipe) == manifest["recipe_sha256"], "Recipe mismatch")
    flags = manifest["configure"]
    require(all(flag in flags for flag in ["--enable-gpl", "--enable-version3", "--disable-nonfree",
            "--disable-autodetect", "--disable-network", "--enable-encoder=h264_videotoolbox"]),
            "Missing reviewed build restrictions")
    require("--enable-nonfree" not in flags, "Nonfree configuration is forbidden")
    components = (sources / "ffmpeg-components.h").read_text()
    enabled = re.findall(r"^#define (CONFIG_\w+_(?:ENCODER|DECODER)) 1$", components, re.M)
    require(enabled == ["CONFIG_H264_VIDEOTOOLBOX_ENCODER"], f"Unexpected codecs: {enabled}")
    for name in ["COPYING.GPLv3", "LICENSE.md", "ffmpeg-config.h", "ffmpeg-config.mak"]:
        require((sources / name).is_file(), f"Missing distribution input: {name}")
    linked = dependencies(worker)
    require({Path(value).name for value in linked if "libav" in value} == PRIVATE,
            "Worker does not link exactly the private encoder libraries")
    require(all(value.startswith("@rpath/") for value in linked if "libav" in value),
            "FFmpeg install names must be relocatable")
    load_commands = command("otool", "-l", str(worker))
    require("@loader_path/../Frameworks/native-video-ffmpeg/lib" in load_commands
            and "@loader_path/native-video-ffmpeg/lib" in load_commands, "Missing worker private runpaths")
    if args.release:
        runpaths = re.findall(r"path (.+) \(offset", load_commands)
        require(all(not path.startswith("/") for path in runpaths), "Release contains an absolute runpath")
    libraries = runtime / "lib"
    for name in PRIVATE:
        require((libraries / name).is_file(), f"Missing {name}")
    checked = []
    for path in sorted(libraries.glob("*.dylib")):
        require(path.resolve().is_relative_to(libraries.resolve()), "Library symlink escapes private runtime")
        if path.is_symlink():
            continue
        require(re.fullmatch(r"libav(codec|util)(\.\d+)*\.dylib", path.name), f"Unexpected library: {path}")
        for dependency in dependencies(path):
            private = dependency.startswith("@rpath/") and Path(dependency).name in PRIVATE
            system = dependency.startswith(("/System/Library/", "/usr/lib/"))
            require(private or system, f"Unbundled dependency: {dependency}")
        require(command("lipo", "-archs", str(path)).strip() == manifest["architecture"], "Library architecture mismatch")
        checked.append(path.name)
    symbols = command("nm", "-gU", str(libraries / "libavcodec.62.dylib"))
    require("_av_tungstn_vtenc_session" in symbols, "Private encoder contract is absent from libavcodec")
    signing = None
    if directory.name == "MacOS" and directory.parent.name == "Contents":
        signing = audit_bundle_signing(worker, [libraries / name for name in checked], args.release)
    isolated = []
    for name in ["tungstn-node", "tungstn-system-helper", "tungstn-media-presenter.node"]:
        path = directory / name
        if path.exists():
            require(not any("libavcodec" in value or "libavutil" in value for value in dependencies(path)),
                    f"FFmpeg ABI escaped the worker: {name}")
            isolated.append(name)
    print(json.dumps({"status": "passed", "ffmpeg": manifest["ffmpeg"], "libraries": checked,
                      "isolated_from": isolated, "bundle_library_validation": signing,
                      "codec_executed": False}, indent=2))


if __name__ == "__main__":
    main()
