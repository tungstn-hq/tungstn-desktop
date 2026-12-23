#!/usr/bin/env python3
"""Build the private macOS encoder libraries and retain exact source inputs.

No encoder is opened by this recipe. Only the isolated video worker links this
ABI. The native encoder remains the runtime default until parity is qualified.
"""
import hashlib
import http.client
import json
import math
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[2]
PREFIX = Path(os.environ.get("TUNGSTN_MACOS_FFMPEG_PREFIX", ROOT / "target/native-video-ffmpeg-macos")).resolve()
BUILD = Path(os.environ.get("TUNGSTN_MACOS_FFMPEG_BUILD_DIRECTORY", ROOT / "target/native-video-ffmpeg-macos-build")).resolve()
VERSION = "8.1.4"
URL = f"https://ffmpeg.org/releases/ffmpeg-{VERSION}.tar.xz"
SHA256 = "8155bdaf6640bfcec206d543a152832d1737a225eb64edf7d9e4f912f0f04bac"
PATCH = ROOT / "patches/ffmpeg-8.1.4-videotoolbox-encoder.patch"
CONFIGURE = [
    "--enable-shared", "--disable-static", "--enable-gpl", "--enable-version3",
    "--disable-nonfree", "--disable-autodetect", "--disable-everything",
    "--disable-programs", "--disable-doc", "--disable-network", "--disable-debug",
    "--disable-avdevice", "--disable-avformat", "--disable-avfilter",
    "--disable-swresample", "--disable-swscale", "--enable-avcodec", "--enable-avutil",
    "--enable-pic", "--enable-pthreads", "--enable-videotoolbox",
    "--enable-encoder=h264_videotoolbox", "--disable-x86asm",
    "--extra-version=tungstn-vt1", "--install-name-dir=@rpath",
    "--extra-cflags=-O2 -fstack-protector-strong -mmacosx-version-min=12.3 "
    f"-ffile-prefix-map={BUILD}=/usr/src/tungstn-media",
    "--extra-ldflags=-mmacosx-version-min=12.3",
]
RETRYABLE_HTTP_STATUSES = frozenset({408, 429, 500, 502, 503, 504})
DOWNLOAD_ATTEMPTS = 5
DOWNLOAD_BACKOFF_SECONDS = 2.0
MAX_RETRY_DELAY_SECONDS = 60.0


def run(arguments, cwd):
    subprocess.run(arguments, cwd=cwd, check=True,
                   env=dict(os.environ, SOURCE_DATE_EPOCH="1789430400"))


def verify_sha256(path, expected_digest):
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


def is_retryable_download_error(error):
    if isinstance(error, urllib.error.HTTPError):
        return error.code in RETRYABLE_HTTP_STATUSES
    return isinstance(error, (urllib.error.URLError, http.client.HTTPException, TimeoutError, OSError))


def retry_delay(attempt, error):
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


def download_to_path(url, destination, timeout=60):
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


def fetch_verified_archive(url, archive, expected_digest, supplied=None):
    if archive.exists():
        if verify_sha256(archive, expected_digest):
            return
        print(f"Cached FFmpeg source archive failed checksum verification; refreshing: {archive}")
    temporary = archive.with_suffix(archive.suffix + ".download")
    try:
        if supplied:
            shutil.copyfile(supplied, temporary)
        else:
            download_to_path(url, temporary, timeout=60)
        if not verify_sha256(temporary, expected_digest):
            raise RuntimeError("FFmpeg source checksum mismatch")
        temporary.replace(archive)
    except Exception:
        temporary.unlink(missing_ok=True)
        raise


def main():
    if sys.platform != "darwin":
        raise SystemExit("The VideoToolbox encoder recipe requires macOS.")
    sources = PREFIX / "sources"
    sources.mkdir(parents=True, exist_ok=True)
    BUILD.mkdir(parents=True, exist_ok=True)
    manifest = {
        "ffmpeg": VERSION, "videotoolbox_encoder_contract": 1,
        "architecture": platform.machine(), "deployment_target": "12.3",
        "inputs": [[URL, "ffmpeg.tar.xz", SHA256]],
        "patches": [[str(PATCH.relative_to(ROOT)), hashlib.sha256(PATCH.read_bytes()).hexdigest()]],
        "configure": CONFIGURE,
        "recipe_sha256": hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
    }
    manifest_path = PREFIX / "build-manifest.json"
    if (manifest_path.exists() and json.loads(manifest_path.read_text()) == manifest
            and (PREFIX / "lib/libavcodec.dylib").exists()
            and (PREFIX / "lib/libavutil.dylib").exists()):
        print("Pinned macOS FFmpeg is current; no codec probe was run.")
        return
    archive = sources / "ffmpeg.tar.xz"
    fetch_verified_archive(URL, archive, SHA256, os.environ.get("TUNGSTN_FFMPEG_SOURCE_ARCHIVE"))
    # Extract into a clean source tree before applying the pinned patch, so a
    # rebuild cannot silently use an old or twice-applied patch.
    source = BUILD / f"ffmpeg-{VERSION}"
    if source.exists():
        shutil.rmtree(source)
    run(["/usr/bin/tar", "--no-same-owner", "--no-same-permissions", "-xf", archive], BUILD)
    run(["patch", "--batch", "--forward", "--fuzz=0", "-p1", "-i", str(PATCH)], source)
    run(["./configure", f"--prefix={PREFIX}", *CONFIGURE], source)
    run(["make", f"-j{min(os.cpu_count() or 2, 8)}"], source)
    if (PREFIX / "lib").exists():
        shutil.rmtree(PREFIX / "lib")
    run(["make", "install"], source)
    patches_dir = sources / "patches"
    if patches_dir.exists():
        shutil.rmtree(patches_dir)
    patches_dir.mkdir()
    shutil.copy2(PATCH, patches_dir / PATCH.name)
    shutil.copy2(__file__, sources / Path(__file__).name)
    for original, destination in [
        ("ffbuild/config.mak", "ffmpeg-config.mak"),
        ("config.h", "ffmpeg-config.h"),
        ("config_components.h", "ffmpeg-components.h"),
        ("COPYING.GPLv3", "COPYING.GPLv3"),
        ("LICENSE.md", "LICENSE.md"),
    ]:
        shutil.copy2(source / original, PREFIX / destination)
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n")


if __name__ == "__main__":
    main()
