#!/usr/bin/env python3
"""Build the isolated decoder's pinned shared FFmpeg, retaining corresponding sources.

Only this executable and the decode worker link this ABI. No host-specific GPU drivers or
CUDA toolkit libraries are bundled. Run in the release baseline container for distributables.
"""
import hashlib
import http.client
import json
import math
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import time
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[2]
PREFIX = Path(os.environ.get("TUNGSTN_FFMPEG_PREFIX", ROOT / "target/native-video-ffmpeg")).resolve()
BUILD = Path(os.environ.get("TUNGSTN_FFMPEG_BUILD_DIRECTORY", ROOT / "target/native-video-ffmpeg-build")).resolve()
FFMPEG = "8.1.4"
HEADERS = "7c8e7fc751f803c672b42c37d9199c8a4f98b327"
VULKAN_HEADERS = "1.4.369"
PATCHES = [ROOT / "patches/ffmpeg-8.1.4-cuda-drm-lifetimes.patch"]
INPUTS = [
    ("https://www.nasm.us/pub/nasm/releasebuilds/2.16.03/nasm-2.16.03.tar.xz", "nasm.tar.xz",
     "1412a1c760bbd05db026b6c0d1657affd6631cd0a63cddb6f73cc6d4aa616148"),
    (f"https://ffmpeg.org/releases/ffmpeg-{FFMPEG}.tar.xz", "ffmpeg.tar.xz",
     "8155bdaf6640bfcec206d543a152832d1737a225eb64edf7d9e4f912f0f04bac"),
    (f"https://codeload.github.com/FFmpeg/nv-codec-headers/tar.gz/{HEADERS}", "nv-codec-headers.tar.gz",
     "cadb3affdbe9121e411ad5407b686f58deafe3b9b03a3d86af354453a23ebf07"),
    (f"https://codeload.github.com/KhronosGroup/Vulkan-Headers/tar.gz/refs/tags/v{VULKAN_HEADERS}", "vulkan-headers.tar.gz",
     "a63c6efc6f611e46aa83d65947398d548a718d3a32075e7b2238a930b3a42ced"),
]
CONFIGURE = [
    "--enable-shared", "--disable-static", "--enable-gpl", "--enable-version3",
    "--disable-nonfree", "--disable-autodetect", "--disable-everything",
    "--disable-programs", "--disable-doc", "--disable-network", "--disable-debug",
    "--disable-avdevice", "--disable-avformat", "--disable-avfilter", "--disable-swresample",
    "--enable-avcodec", "--enable-avutil", "--enable-swscale", "--enable-pic",
    "--enable-libdrm", "--enable-vaapi", "--enable-ffnvcodec", "--enable-nvdec",
    "--enable-vulkan", "--disable-vulkan-static", "--extra-version=tungstn1",
    "--enable-decoder=h264,hevc,av1,vp8,vp9",
    "--enable-parser=h264,hevc,av1,vp8,vp9",
    "--enable-hwaccel=h264_vaapi,hevc_vaapi,av1_vaapi,vp8_vaapi,vp9_vaapi,h264_nvdec,hevc_nvdec,av1_nvdec,vp8_nvdec,vp9_nvdec",
    "--extra-cflags=-O2 -fstack-protector-strong -ffile-prefix-map=" + str(BUILD) + "=/usr/src/tungstn-media"
    + " -I" + str(BUILD / f"Vulkan-Headers-{VULKAN_HEADERS}/include"),
    "--extra-ldflags=-Wl,-z,relro,-z,now",
]
RETRYABLE_HTTP_STATUSES = frozenset({408, 429, 500, 502, 503, 504})
DOWNLOAD_ATTEMPTS = 5
DOWNLOAD_BACKOFF_SECONDS = 2.0
MAX_RETRY_DELAY_SECONDS = 60.0


def run(args, cwd, env=None):
    subprocess.run(args, cwd=cwd, env=env, check=True)


def verify_sha256(path: Path, expected_digest: str) -> bool:
    return hashlib.sha256(path.read_bytes()).hexdigest() == expected_digest


def retry_after_header(headers):
    if not headers:
        return None
    value = headers.get("Retry-After")
    if value is not None:
        return value
    if hasattr(headers, "items"):
        for key, candidate in headers.items():
            if key.lower() == "retry-after":
                return candidate
    return None


def is_retryable_download_error(error: BaseException) -> bool:
    if isinstance(error, urllib.error.HTTPError):
        return error.code in RETRYABLE_HTTP_STATUSES
    return isinstance(error, (urllib.error.URLError, http.client.HTTPException, TimeoutError, OSError))


def retry_delay(attempt: int, error: BaseException) -> float:
    delay = min(DOWNLOAD_BACKOFF_SECONDS * (2 ** (attempt - 1)), MAX_RETRY_DELAY_SECONDS)
    if isinstance(error, urllib.error.HTTPError) and error.code in (429, 503):
        retry_after = retry_after_header(error.headers)
        if retry_after is not None:
            try:
                parsed = float(str(retry_after).strip())
            except ValueError:
                parsed = None
            if parsed is not None and math.isfinite(parsed) and parsed >= 0:
                return min(parsed, MAX_RETRY_DELAY_SECONDS)
    return delay


def download_to_path(url: str, destination: Path, timeout: int = 60) -> None:
    for attempt in range(1, DOWNLOAD_ATTEMPTS + 1):
        try:
            with urllib.request.urlopen(url, timeout=timeout) as response, destination.open("wb") as output:
                shutil.copyfileobj(response, output)
            return
        except (urllib.error.URLError, http.client.HTTPException, TimeoutError, OSError) as error:
            destination.unlink(missing_ok=True)
            if not is_retryable_download_error(error) or attempt >= DOWNLOAD_ATTEMPTS:
                raise
            delay = retry_delay(attempt, error)
            if isinstance(error, urllib.error.HTTPError):
                error.close()
            print(
                f"Transient download failure for {url} "
                f"(attempt {attempt}/{DOWNLOAD_ATTEMPTS}): {error}; retrying in {delay:.1f}s",
                file=sys.stderr,
            )
            time.sleep(delay)


def fetch_verified_archive(url: str, archive: Path, expected_digest: str) -> None:
    if archive.exists():
        if verify_sha256(archive, expected_digest):
            return
        print(f"Cached source archive failed checksum verification; downloading again: {archive}")
    temporary = archive.with_suffix(archive.suffix + ".download")
    try:
        download_to_path(url, temporary, timeout=60)
        if not verify_sha256(temporary, expected_digest):
            temporary.unlink(missing_ok=True)
            raise RuntimeError(f"source checksum mismatch: {archive}")
        temporary.replace(archive)
    except Exception:
        temporary.unlink(missing_ok=True)
        raise


def main():
    BUILD.mkdir(parents=True, exist_ok=True)
    source_dir = PREFIX / "sources"
    source_dir.mkdir(parents=True, exist_ok=True)
    manifest = {"ffmpeg": FFMPEG, "nv_codec_headers": HEADERS, "vulkan_headers": VULKAN_HEADERS,
                "cuda_drm_contract": 1, "inputs": [list(item) for item in INPUTS],
                "patches": [[str(path.relative_to(ROOT)), hashlib.sha256(path.read_bytes()).hexdigest()] for path in PATCHES],
                "configure": CONFIGURE, "recipe_sha256": hashlib.sha256(Path(__file__).read_bytes()).hexdigest()}
    manifest_path = PREFIX / "build-manifest.json"
    if manifest_path.exists() and json.loads(manifest_path.read_text()) == manifest and (PREFIX / "lib/libavcodec.so").exists():
        return
    ffmpeg = BUILD / f"ffmpeg-{FFMPEG}"
    if ffmpeg.exists():
        shutil.rmtree(ffmpeg)
    for url, filename, digest in INPUTS:
        archive = source_dir / filename
        fetch_verified_archive(url, archive, digest)
        with tarfile.open(archive) as source:
            source.extractall(BUILD, filter="data")
    nasm = BUILD / "nasm-2.16.03"
    tools = BUILD / "tools"
    if not (tools / "bin/nasm").exists():
        run(["./configure", f"--prefix={tools}"], nasm)
        run(["make", "-j4"], nasm)
        run(["make", "install"], nasm)
    headers = BUILD / f"nv-codec-headers-{HEADERS}"
    run(["make", "install", f"PREFIX={BUILD / 'headers'}"], headers)
    env = dict(os.environ, PKG_CONFIG_PATH=str(BUILD / "headers/lib/pkgconfig"), SOURCE_DATE_EPOCH="1789430400",
               PATH=str(tools / "bin") + os.pathsep + os.environ.get("PATH", ""))
    patches_dir = source_dir / "patches"
    if patches_dir.exists():
        shutil.rmtree(patches_dir)
    for patch in PATCHES:
        run(["patch", "--batch", "--forward", "--fuzz=0", "-p1", "-i", str(patch)], ffmpeg)
        bundled = source_dir / patch.relative_to(ROOT)
        bundled.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(patch, bundled)
    run(["./configure", f"--prefix={PREFIX}", *CONFIGURE], ffmpeg, env)
    run(["make", f"-j{min(os.cpu_count() or 2, 12)}"], ffmpeg, env)
    run(["make", "install"], ffmpeg, env)
    # Header-only build input, not a bundled graphics loader/driver. FFmpeg loads the
    # optional system Vulkan loader only when the CUDA presentation adapter requests it.
    vulkan = BUILD / f"Vulkan-Headers-{VULKAN_HEADERS}"
    for name in ["vulkan", "vk_video"]:
        shutil.copytree(vulkan / "include" / name, PREFIX / "include" / name, dirs_exist_ok=True)
    (PREFIX / "include/tungstn_ffmpeg_contract.h").write_text(
        "// Generated by build-linux-ffmpeg.py; see the bundled CUDA/DRM lifetime patch.\n"
        "#define TUNGSTN_FFMPEG_CUDA_DRM_CONTRACT 1\n")
    shutil.copytree(vulkan / "LICENSES", PREFIX / "notices/Vulkan-Headers", dirs_exist_ok=True)
    shutil.copy2(vulkan / "LICENSE.md", PREFIX / "notices/Vulkan-Headers/LICENSE.md")
    shutil.copy2(ffmpeg / "ffbuild/config.mak", PREFIX / "ffmpeg-config.mak")
    shutil.copy2(ffmpeg / "config.h", PREFIX / "ffmpeg-config.h")
    shutil.copy2(ffmpeg / "COPYING.GPLv3", PREFIX / "COPYING.GPLv3")
    shutil.copy2(headers / "README", PREFIX / "nv-codec-headers-README")
    shutil.copy2(__file__, source_dir / Path(__file__).name)
    # Preserve the exact interface header notices, not a hand-written license summary.
    shutil.copytree(headers / "include", PREFIX / "notices/nv-codec-headers", dirs_exist_ok=True)
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n")


if __name__ == "__main__":
    main()
