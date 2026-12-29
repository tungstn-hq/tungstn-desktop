#!/usr/bin/env python3
"""Stage the checksum-pinned Exiv2 runtime. No runtime downloads or PATH lookup."""
import argparse
import hashlib
import http.client
import json
import math
import os
import platform
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.error
import urllib.request
import zipfile

ROOT = Path(__file__).resolve().parents[2]
VERSION = "0.28.9"
SOURCE_SHA256 = "700b76b97695b2fab4ef8c79619c68ae57d09e0c130724791cafbd39e0eb4aef"
ASSETS = {
    ("Linux", "x86_64"): ("Linux-x86_64.tar.gz", "78f2b5493a04fd6ce064562578c373a474a13c7ec1f4f7d143f7e914b8efab6b"),
    ("Linux", "aarch64"): ("Linux-aarch64.tar.gz", "c2025e022827c9f1629510e8eda3232ad75cd33979272310e9a724107d128509"),
    ("Windows", "AMD64"): ("2022msvc-AMD64.zip", "47b455d7102d5d3b92227e580c582d4c36f0291902dc70af95062c32852d3f1c"),
}
RETRYABLE_HTTP_STATUSES = frozenset({408, 429, 500, 502, 503, 504})
DOWNLOAD_ATTEMPTS = 5
DOWNLOAD_BACKOFF_SECONDS = 2.0
MAX_RETRY_DELAY_SECONDS = 60.0


def stage(release=False, archive=None):
    if platform.system() == "Darwin":
        return stage_macos(release, archive)
    suffix, digest = ASSETS.get((platform.system(), platform.machine()), (None, None))
    if not suffix:
        raise SystemExit("No qualified Exiv2 build for this OS/architecture; image tools must be qualified before packaging.")
    asset = f"exiv2-{VERSION}-{suffix}"
    url = f"https://github.com/Exiv2/exiv2/releases/download/v{VERSION}/{asset}"
    destination = ROOT / "target" / ("release" if release else "debug") / "image-tools"
    executable = destination / "bin" / ("exiv2.exe" if os.name == "nt" else "exiv2")
    stamp = destination / "provenance.json"
    provenance = {"version": VERSION, "url": url, "sha256": digest}
    if os.name == "nt":
        provenance["runtime_policy"] = "bundled-v2" if release else "bundled-or-system-v2"
    if stamp.exists() and json.loads(stamp.read_text()) == provenance and executable.exists():
        if os.name != "nt":
            executable.chmod(executable.stat().st_mode | 0o111)
        shutil.copytree(ROOT / "LICENSES/exiv2", destination / "licenses", dirs_exist_ok=True)
        try:
            smoke(executable)
        except (OSError, subprocess.SubprocessError, RuntimeError):
            if os.name != "nt":
                raise
            print("Cached Exiv2 runtime failed its check; restaging Windows dependencies.")
        else:
            return
    cache = ROOT / "target" / "image-tools-downloads"
    cache.mkdir(parents=True, exist_ok=True)
    archive = verified_archive(url, cache / asset, digest, archive)
    destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="image-tools-", dir=cache) as temporary:
        unpacked = Path(temporary)
        if suffix.endswith(".zip"):
            with zipfile.ZipFile(archive) as package:
                package.extractall(unpacked)
        else:
            with tarfile.open(archive) as package:
                package.extractall(unpacked, filter="data")
        roots = list(unpacked.glob(f"exiv2-{VERSION}*"))
        if len(roots) != 1:
            raise SystemExit("Unexpected Exiv2 archive layout")
        source = roots[0]
        staged = unpacked / "staged"
        (staged / "bin").mkdir(parents=True)
        shutil.copy2(source / "bin" / executable.name, staged / "bin" / executable.name)
        for dll in (source / "bin").glob("*.dll"):
            shutil.copy2(dll, staged / "bin" / dll.name)
        if os.name == "nt":
            stage_windows_crt(staged / "bin", allow_system=not release)
        if (source / "lib").exists():
            (staged / "lib").mkdir()
            for library in (source / "lib").iterdir():
                if ".so" in library.name or library.suffix == ".dylib":
                    if library.is_symlink():
                        (staged / "lib" / library.name).symlink_to(os.readlink(library))
                    elif library.is_file():
                        shutil.copy2(library, staged / "lib" / library.name)
        shutil.copytree(ROOT / "LICENSES" / "exiv2", staged / "licenses")
        (staged / "provenance.json").write_text(json.dumps(provenance, indent=2) + "\n")
        smoke(staged / "bin" / executable.name)
        if destination.exists():
            shutil.rmtree(destination)
        shutil.move(staged, destination)
    size = sum(p.stat().st_size for p in destination.rglob("*") if p.is_file() and not p.is_symlink())
    print(f"Staged Exiv2 {VERSION}: {size:,} bytes in {destination}")


def header_value(headers, name):
    if not headers:
        return None
    value = headers.get(name)
    if value is not None:
        return value
    if hasattr(headers, "items"):
        lowered = name.lower()
        for key, candidate in headers.items():
            if key.lower() == lowered:
                return candidate
    return None


def retry_after_header(headers):
    return header_value(headers, "Retry-After")


def expected_content_length(response):
    headers = getattr(response, "headers", None)
    encoding = header_value(headers, "Content-Encoding")
    if encoding and str(encoding).strip().lower() != "identity":
        return None
    raw = header_value(headers, "Content-Length")
    if raw is None:
        return None
    try:
        parsed = int(str(raw).strip())
    except ValueError:
        return None
    return parsed if parsed >= 0 else None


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


def download_to_path(url, destination, timeout=120):
    for attempt in range(1, DOWNLOAD_ATTEMPTS + 1):
        try:
            with urllib.request.urlopen(url, timeout=timeout) as response, destination.open("wb") as output:
                expected = expected_content_length(response)
                written = 0
                while chunk := response.read(65536):
                    output.write(chunk)
                    written += len(chunk)
                if expected is not None and written != expected:
                    if written < expected:
                        raise http.client.IncompleteRead(b"", expected - written)
                    raise http.client.HTTPException(
                        f"unexpected response length: received {written} bytes, expected {expected}"
                    )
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


def verified_archive(url, cached_path, digest, archive=None):
    """Reuse verified archives and publish downloads only after checksum validation."""
    path = Path(archive) if archive is not None else cached_path
    if path.exists() and hashlib.sha256(path.read_bytes()).hexdigest() == digest:
        return path
    if archive is not None:
        raise SystemExit(f"Archive is missing or has a checksum mismatch: {path}")
    if cached_path.exists():
        print(f"Cached archive failed checksum verification; downloading again: {cached_path}")
    cached_path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="archive-download-", dir=cached_path.parent) as temporary:
        downloaded = Path(temporary) / cached_path.name
        download_to_path(url, downloaded, timeout=120)
        data = downloaded.read_bytes()
        actual = hashlib.sha256(data).hexdigest()
        if actual != digest:
            raise SystemExit(
                f"Archive checksum mismatch for {url}: expected {digest}, got {actual} ({len(data)} bytes)"
            )
        downloaded.replace(cached_path)
    return cached_path


def smoke(executable):
    result = subprocess.run([str(executable), "-V"], check=True, capture_output=True, timeout=10)
    if result.stdout.splitlines()[:1] != [f"exiv2 {VERSION}".encode()]:
        raise RuntimeError("Unexpected Exiv2 executable version")


def windows_crt_directories():
    roots = []
    if os.environ.get("VCToolsRedistDir"):
        roots.append(Path(os.environ["VCToolsRedistDir"]))
    vswhere = Path(os.environ.get("ProgramFiles(x86)", "C:/Program Files (x86)")) / "Microsoft Visual Studio/Installer/vswhere.exe"
    if vswhere.exists():
        installations = json.loads(subprocess.check_output([str(vswhere), "-products", "*", "-sort", "-format", "json"]))
        for installation in installations:
            roots.extend(sorted((Path(installation["installationPath"]) / "VC/Redist/MSVC").glob("*"), reverse=True))
    for root in roots:
        yield from root.glob("x64/Microsoft.VC*.CRT")


def stage_windows_crt(destination, allow_system=False):
    # Official Exiv2 uses /MD. Qualify each app-local runtime before accepting it:
    # an older installed VS toolset can contain DLLs that crash this Exiv2 build.
    failures = []
    for crt in windows_crt_directories():
        if not all((crt / name).is_file() for name in ("msvcp140.dll", "vcruntime140.dll", "vcruntime140_1.dll")):
            continue
        files = {}
        for dll in crt.glob("*.dll"):
            shutil.copy2(dll, destination / dll.name)
            files[dll.name] = hashlib.sha256(dll.read_bytes()).hexdigest()
        try:
            smoke(destination / "exiv2.exe")
        except (OSError, subprocess.SubprocessError, RuntimeError) as error:
            failures.append(f"{crt}: {error}")
            # Remove every rejected DLL before trying another runtime, including
            # optional DLLs that may not exist in the next candidate.
            for name in files:
                (destination / name).unlink()
            continue
        manifest = {"source": "visual-studio", "toolset": crt.parent.parent.name, "files": files}
        (destination.parent / "msvc-runtime.json").write_text(json.dumps(manifest, indent=2) + "\n")
        return
    if allow_system:
        # Development can use the installed CRT. Release packages must carry
        # their own qualified redistributable so they also work on clean PCs.
        try:
            smoke(destination / "exiv2.exe")
        except (OSError, subprocess.SubprocessError, RuntimeError) as error:
            failures.append(f"Installed Visual C++ runtime: {error}")
        else:
            manifest = {"source": "system", "files": {}}
            (destination.parent / "msvc-runtime.json").write_text(json.dumps(manifest, indent=2) + "\n")
            print("Using the installed Visual C++ runtime for development Exiv2.")
            return
    message = (
        "No compatible Visual Studio x64 redistributable CRT was found for Exiv2. "
        "Install current Visual Studio 2022 (or newer) C++ Build Tools, or set "
        "VCToolsRedistDir to a compatible VC/Redist/MSVC/<version> directory."
    )
    if allow_system:
        message += " For development, installing the current Visual C++ x64 Redistributable is also sufficient."
    raise SystemExit(message + "\n" + "\n".join(failures))


def stage_macos(release, archive):
    # The upstream macOS asset references Homebrew dylibs. Build the same pinned
    # source with optional readers/NLS/config support disabled, linking only SDK
    # zlib/expat and system C++ libraries. No user-installed Homebrew is needed.
    destination = ROOT / "target" / ("release" if release else "debug") / "image-tools"
    executable = destination / "bin/exiv2"
    provenance = {"version": VERSION, "source_sha256": SOURCE_SHA256, "build_policy": "macos-system-libs-v1", "arch": platform.machine()}
    stamp = destination / "provenance.json"
    if stamp.exists() and json.loads(stamp.read_text()) == provenance and executable.exists():
        executable.chmod(executable.stat().st_mode | 0o111)
        shutil.copytree(ROOT / "LICENSES/exiv2", destination / "licenses", dirs_exist_ok=True)
        smoke(executable)
        return
    cache = ROOT / "target/image-tools-downloads"
    cache.mkdir(parents=True, exist_ok=True)
    archive = verified_archive(
        f"https://github.com/Exiv2/exiv2/archive/refs/tags/v{VERSION}.tar.gz",
        cache / f"exiv2-{VERSION}-source.tar.gz", SOURCE_SHA256, archive,
    )
    sdk = subprocess.check_output(["xcrun", "--show-sdk-path"], text=True).strip()
    with tempfile.TemporaryDirectory(prefix="exiv2-build-", dir=cache) as temporary:
        work = Path(temporary)
        # Apple's Command Line Tools Python lacks tarfile's extraction filters.
        subprocess.run(
            ["/usr/bin/tar", "--no-same-owner", "--no-same-permissions", "-xf", archive, "-C", work],
            check=True,
        )
        build = work / "build"
        args = ["cmake", "-S", str(work / f"exiv2-{VERSION}"), "-B", str(build), "-DCMAKE_BUILD_TYPE=Release", "-DBUILD_SHARED_LIBS=OFF", f"-DCMAKE_OSX_SYSROOT={sdk}", f"-DZLIB_LIBRARY={sdk}/usr/lib/libz.tbd", f"-DZLIB_INCLUDE_DIR={sdk}/usr/include", f"-DEXPAT_LIBRARY={sdk}/usr/lib/libexpat.tbd", f"-DEXPAT_INCLUDE_DIR={sdk}/usr/include"]
        args += [f"-D{option}=OFF" for option in ["EXIV2_ENABLE_NLS", "EXIV2_ENABLE_INIH", "EXIV2_ENABLE_BMFF", "EXIV2_ENABLE_VIDEO", "EXIV2_ENABLE_BROTLI", "EXIV2_ENABLE_WEBREADY", "EXIV2_ENABLE_CURL", "EXIV2_BUILD_SAMPLES", "EXIV2_BUILD_DOC", "EXIV2_BUILD_UNIT_TESTS"]]
        subprocess.run(args, check=True)
        subprocess.run(["cmake", "--build", str(build), "--target", "exiv2", "--parallel", "4"], check=True)
        staged_executable = build / "bin/exiv2"
        libraries = subprocess.check_output(["otool", "-L", str(staged_executable)], text=True).splitlines()[1:]
        if any(not line.strip().startswith(("/usr/lib/", "/System/Library/")) for line in libraries):
            raise SystemExit("Exiv2 build links a non-system native dependency")
        smoke(staged_executable)
        if destination.exists():
            shutil.rmtree(destination)
        (destination / "bin").mkdir(parents=True)
        shutil.copy2(staged_executable, executable)
        subprocess.run(["codesign", "--force", "--sign", "-", str(executable)], check=True)
        shutil.copytree(ROOT / "LICENSES/exiv2", destination / "licenses")
        stamp.write_text(json.dumps(provenance, indent=2) + "\n")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--release", action="store_true")
    parser.add_argument("--archive", help="Use a previously downloaded, checksum-verified archive")
    options = parser.parse_args()
    stage(options.release, options.archive)
