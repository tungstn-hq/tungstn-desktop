#!/usr/bin/env python3
"""Audit the worker's isolated shared-library ABI and corresponding FFmpeg inputs."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess

ROOT = Path(__file__).resolve().parents[2]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--directory", type=Path, default=ROOT / "target/release")
    parser.add_argument("--static-only", action="store_true", help="read sources and ELF metadata without executing binaries or ldd")
    args = parser.parse_args()
    directory = args.directory.resolve()
    libraries = directory / "native-video-ffmpeg"
    manifest = json.loads((libraries / "build-manifest.json").read_text())
    assert manifest["ffmpeg"] == "8.1.4"
    assert {"--enable-gpl", "--enable-version3", "--disable-nonfree", "--disable-autodetect", "--disable-network",
            "--enable-vulkan", "--disable-vulkan-static", "--extra-version=tungstn1"}.issubset(manifest["configure"])
    assert manifest["cuda_drm_contract"] == 1 and manifest["vulkan_headers"] == "1.4.369"
    assert "--enable-nonfree" not in manifest["configure"]
    for _, filename, digest in manifest["inputs"]:
        assert hashlib.sha256((libraries / "sources" / filename).read_bytes()).hexdigest() == digest
    assert {name for name, _ in manifest["patches"]} == {"patches/ffmpeg-8.1.4-cuda-drm-lifetimes.patch"}
    for filename, digest in manifest["patches"]:
        assert hashlib.sha256((libraries / "sources" / filename).read_bytes()).hexdigest() == digest
    for notice in ["LICENSE.md", "Apache-2.0.txt", "MIT.txt"]:
        assert (libraries / "notices/Vulkan-Headers" / notice).is_file()
    assert hashlib.sha256((libraries / "sources/build-linux-ffmpeg.py").read_bytes()).hexdigest() == manifest["recipe_sha256"]
    dependencies = {}
    for name in [
        "tungstn-video-worker",
        "tungstn-video-decode-worker",
        "tungstn-node",
        "tungstn-media-presenter.node",
    ]:
        binary = directory / name
        dynamic = subprocess.check_output(["readelf", "-d", binary], text=True)
        dependencies[name] = re.findall(r"Shared library: \[(.*?)\]", dynamic)
        codec_abis = [dep for dep in dependencies[name] if re.match(r"lib(avcodec|avutil|swscale)\.so", dep)]
        assert bool(codec_abis) == (name == "tungstn-video-decode-worker"), f"unexpected codec ABI in {name}"
        forbidden_drivers = (
            r"lib(cuda|nvcuvid|nvidia|npp|vulkan)"
            if name == "tungstn-video-worker"
            else r"lib(cuda|nvcuvid|nvidia|npp)"
        )
        assert not any(
            re.match(forbidden_drivers, dep) for dep in dependencies[name]
        ), f"driver/stub/loader library linked into {name}"
    shared = sorted((libraries / "lib").glob("*.so"))
    assert {library.name for library in shared} == {"libavcodec.so", "libavutil.so", "libswscale.so"}
    for library in (libraries / "lib").glob("*.so*"):
        assert re.fullmatch(r"lib(avcodec|avutil|swscale)\.so(?:\.\d+)*", library.name), "unreviewed bundled library"
    for library in shared:
        dynamic = subprocess.check_output(["readelf", "-d", library], text=True)
        needed = re.findall(r"Shared library: \[(.*?)\]", dynamic)
        assert not any(re.match(r"lib(cuda|nvcuvid|nvidia|npp|vulkan)", dep) for dep in needed), "optional driver/loader is a mandatory dependency"
        dependencies[f"native-video-ffmpeg/lib/{library.name}"] = needed
    if args.static_only:
        print(json.dumps({"mode": "static-only", "dependencies": dependencies,
                          "runtime_checks": "not performed"}, indent=2))
        return
    linked = subprocess.check_output(["ldd", directory / "tungstn-video-decode-worker"], text=True)
    assert "not found" not in linked, linked
    for line in linked.splitlines():
        if re.search(r"lib(avcodec|avutil|swscale)\.so", line):
            assert str(libraries / "lib") in line, line
    build = json.loads(subprocess.check_output([directory / "tungstn-video-decode-worker", "--build-info"], text=True))
    assert build["version"] == "8.1.4-tungstn1" and "GPL version 3" in build["license"]
    assert "--enable-nonfree" not in build["configuration"]
    print(json.dumps({"build": build, "dependencies": dependencies, "library_resolution": linked}, indent=2))


if __name__ == "__main__":
    main()
