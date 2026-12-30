#!/usr/bin/env python3
"""Build the isolated Windows decoder's pinned shared FFmpeg (D3D11VA), retaining sources.

Only the isolated Windows decode worker links and loads this private ABI.
No nonfree components are enabled; only GPLv3 D3D11VA hardware decode support
for AV1, H.264, HEVC, and VP9 is built.
"""
import hashlib
import http.client
import json
import math
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import sys
import tarfile
import time
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[2]
PREFIX = Path(
    os.environ.get("TUNGSTN_WINDOWS_FFMPEG_PREFIX", ROOT / "target/native-video-ffmpeg-windows")
).resolve()
BUILD = Path(
    os.environ.get(
        "TUNGSTN_WINDOWS_FFMPEG_BUILD_DIRECTORY",
        ROOT / "target/native-video-ffmpeg-windows-build",
    )
).resolve()

FFMPEG = "8.1.4"
FFMPEG_URL = f"https://ffmpeg.org/releases/ffmpeg-{FFMPEG}.tar.xz"
FFMPEG_SHA256 = "8155bdaf6640bfcec206d543a152832d1737a225eb64edf7d9e4f912f0f04bac"
INPUTS = [
    (FFMPEG_URL, "ffmpeg.tar.xz", FFMPEG_SHA256),
]

GNU_MAKE_VERSION = "4.4.1"
GNU_MAKE_URL = f"https://ftp.gnu.org/gnu/make/make-{GNU_MAKE_VERSION}.tar.gz"
GNU_MAKE_SHA256 = "dd16fb1d67bfab79a72f5e8390735c49e3e8e70b4945a15ab1f81ddb78658fb3"

CONFIGURE = [
    "--toolchain=msvc",
    "--arch=x86_64",
    "--target-os=win64",
    "--enable-shared",
    "--disable-static",
    "--enable-gpl",
    "--enable-version3",
    "--disable-nonfree",
    "--disable-autodetect",
    "--disable-everything",
    "--disable-programs",
    "--disable-doc",
    "--disable-network",
    "--disable-debug",
    "--disable-avdevice",
    "--disable-avformat",
    "--disable-avfilter",
    "--disable-swresample",
    "--disable-swscale",
    "--enable-avcodec",
    "--enable-avutil",
    "--enable-d3d11va",
    "--disable-x86asm",
    "--extra-version=tungstn-win1",
    "--enable-decoder=av1,h264,hevc,vp9",
    "--enable-parser=av1,h264,hevc,vp9",
    "--enable-hwaccel=av1_d3d11va,av1_d3d11va2,h264_d3d11va,h264_d3d11va2,hevc_d3d11va,hevc_d3d11va2,vp9_d3d11va,vp9_d3d11va2",
    "--extra-cflags=-O2",
]

REQUIRED_LIBS = ("avcodec.lib", "avutil.lib")
REQUIRED_HEADERS = (
    "include/libavcodec/avcodec.h",
    "include/libavutil/hwcontext_d3d11va.h",
)
REQUIRED_METADATA = (
    "COPYING.GPLv3",
    "LICENSE.md",
    "ffmpeg-config.mak",
    "ffmpeg-config.h",
)
REQUIRED_POSIX_TOOLS = (
    "sh.exe",
    "awk.exe",
    "sed.exe",
    "grep.exe",
    "tr.exe",
    "cmp.exe",
    "pr.exe",
    "install.exe",
    "sort.exe",
    "find.exe",
)

RETRYABLE_HTTP_STATUSES = frozenset({408, 429, 500, 502, 503, 504})
DOWNLOAD_ATTEMPTS = 5
DOWNLOAD_BACKOFF_SECONDS = 2.0
MAX_RETRY_DELAY_SECONDS = 60.0


def run(args, cwd, env=None):
    subprocess.run(args, cwd=cwd, env=env, check=True)


def verify_sha256(path: Path, expected_digest: str) -> bool:
    hasher = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            hasher.update(chunk)
    return hasher.hexdigest() == expected_digest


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
    return isinstance(
        error,
        (urllib.error.URLError, http.client.HTTPException, TimeoutError, OSError),
    )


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
            with (
                urllib.request.urlopen(url, timeout=timeout) as response,
                destination.open("wb") as output,
            ):
                shutil.copyfileobj(response, output)
            return
        except (
            urllib.error.URLError,
            http.client.HTTPException,
            TimeoutError,
            OSError,
        ) as error:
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


def fetch_verified_archive(
    url: str, archive: Path, expected_digest: str, supplied: str | None = None
) -> None:
    if archive.exists():
        if verify_sha256(archive, expected_digest):
            return
        print(f"Cached source archive failed checksum verification; downloading again: {archive}")
    temporary = archive.with_suffix(archive.suffix + ".download")
    try:
        if supplied:
            shutil.copyfile(supplied, temporary)
        else:
            download_to_path(url, temporary, timeout=60)
        if not verify_sha256(temporary, expected_digest):
            temporary.unlink(missing_ok=True)
            raise RuntimeError(f"source checksum mismatch: {archive}")
        temporary.replace(archive)
    except Exception:
        temporary.unlink(missing_ok=True)
        raise


def get_env_ci(env: dict[str, str], key: str, default: str = "") -> str:
    target = key.upper()
    for existing_key, value in env.items():
        if existing_key.upper() == target:
            return value
    return default


def set_env_ci(env: dict[str, str], key: str, value: str) -> None:
    target = key.upper()
    for existing_key in [candidate for candidate in env if candidate.upper() == target]:
        del env[existing_key]
    env[key] = value


def norm_path_key(value: str | Path) -> str:
    return os.path.normcase(os.path.normpath(str(value)))


def find_vcvars64() -> Path | None:
    program_files_x86 = Path(os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)"))
    vswhere = program_files_x86 / "Microsoft Visual Studio/Installer/vswhere.exe"
    if vswhere.is_file():
        for extra_args in ([], ["-prerelease"]):
            result = subprocess.run(
                [
                    str(vswhere),
                    "-latest",
                    "-products",
                    "*",
                    *extra_args,
                    "-requires",
                    "Microsoft.VisualStudio.Component.VC.Tools.x86.x64",
                    "-property",
                    "installationPath",
                ],
                capture_output=True,
                text=True,
                errors="replace",
                check=False,
            )
            if result.returncode == 0:
                for line in result.stdout.splitlines():
                    install_path = line.strip()
                    if not install_path:
                        continue
                    candidate = Path(install_path) / "VC/Auxiliary/Build/vcvars64.bat"
                    if candidate.is_file():
                        return candidate

    # Fallback filesystem probe for environments where vswhere COM lookup is unavailable.
    program_files = Path(os.environ.get("ProgramFiles", r"C:\Program Files"))
    preferred_versions = ("18", "2022", "2019", "2017")
    preferred_editions = ("Enterprise", "Professional", "Community", "BuildTools", "Preview")
    for base in (program_files, program_files_x86):
        vs_root = base / "Microsoft Visual Studio"
        if not vs_root.is_dir():
            continue
        version_dirs = [p for p in vs_root.iterdir() if p.is_dir()]
        version_dirs.sort(
            key=lambda p: (
                preferred_versions.index(p.name) if p.name in preferred_versions else len(preferred_versions),
                p.name,
            )
        )
        for version_dir in version_dirs:
            edition_dirs = [p for p in version_dir.iterdir() if p.is_dir()]
            edition_dirs.sort(
                key=lambda p: (
                    preferred_editions.index(p.name) if p.name in preferred_editions else len(preferred_editions),
                    p.name,
                )
            )
            for edition_dir in edition_dirs:
                candidate = edition_dir / "VC/Auxiliary/Build/vcvars64.bat"
                if candidate.is_file():
                    return candidate
    return None


def discover_msvc_env() -> dict[str, str]:
    current_env = dict(os.environ)
    cl_existing = shutil.which("cl", path=get_env_ci(current_env, "PATH"))
    target_arch = get_env_ci(current_env, "VSCMD_ARG_TGT_ARCH").lower()
    if cl_existing:
        cl_dir = Path(cl_existing).resolve().parent
        arch_ok = target_arch == "x64" or (
            target_arch == "" and cl_dir.name.lower() in ("x64", "amd64")
        )
        if (
            arch_ok
            and (cl_dir / "link.exe").is_file()
            and (cl_dir / "lib.exe").is_file()
            and get_env_ci(current_env, "INCLUDE")
            and get_env_ci(current_env, "LIB")
        ):
            return current_env

    vcvars64 = find_vcvars64()
    if vcvars64 is None:
        raise RuntimeError(
            "Could not locate Visual Studio x64 C++ build tools (vcvars64.bat). "
            "Install Visual Studio 2022/2025 Build Tools with C++ x64/x86 build tools."
        )

    result = subprocess.run(
        f'cmd.exe /d /s /c "call "{vcvars64}" >nul && set"',
        capture_output=True,
        text=True,
        errors="replace",
        check=False,
    )
    if result.returncode != 0:
        raise RuntimeError(
            f"vcvars64.bat at {vcvars64} exited with code {result.returncode}: "
            f"{(result.stderr or result.stdout).strip()}"
        )
    env: dict[str, str] = {}
    for line in result.stdout.splitlines():
        if not line or line.startswith("=") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        if key:
            env[key] = value
    if not shutil.which("cl", path=get_env_ci(env, "PATH")):
        raise RuntimeError(f"vcvars64.bat at {vcvars64} did not put cl.exe on PATH")
    return env


def is_wsl_bash(candidate: Path) -> bool:
    normalized = norm_path_key(candidate)
    return any(
        marker in normalized
        for marker in ("\\windows\\system32\\", "\\windows\\syswow64\\", "\\windowsapps\\")
    )


def has_required_posix_tools(directory: Path) -> bool:
    if not directory.is_dir():
        return False
    return all((directory / tool).is_file() for tool in REQUIRED_POSIX_TOOLS)


def is_posix_runtime_dir(directory: Path) -> bool:
    if not directory.is_dir():
        return False
    return any((directory / dll).is_file() for dll in ("msys-2.0.dll", "cygwin1.dll"))


def is_competing_posix_dir(directory: Path, windir_prefix: str) -> bool:
    if not directory.is_dir():
        return False
    key = norm_path_key(directory)
    if key == windir_prefix or key.startswith(windir_prefix + os.sep) or "\\windowsapps" in key:
        return False
    return any(
        (directory / marker).is_file()
        for marker in ("msys-2.0.dll", "cygwin1.dll", "sh.exe", "bash.exe")
    )


def is_gnu_make(candidate: Path) -> bool:
    if not candidate.is_file():
        return False
    result = subprocess.run(
        [str(candidate), "--version"],
        capture_output=True,
        text=True,
        errors="replace",
        check=False,
    )
    return result.returncode == 0 and "gnu make" in result.stdout.lower()


def discover_bash() -> Path:
    program_files = Path(os.environ.get("ProgramFiles", r"C:\Program Files"))
    program_files_x86 = Path(os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)"))
    candidates = [
        Path(r"C:\msys64\usr\bin\bash.exe"),
        Path(r"C:\Program Files\Git\usr\bin\bash.exe"),
        program_files / "Git/usr/bin/bash.exe",
        program_files_x86 / "Git/usr/bin/bash.exe",
    ]
    which_bash = shutil.which("bash")
    if which_bash:
        which_path = Path(which_bash)
        if not is_wsl_bash(which_path):
            candidates.append(which_path)

    seen: set[str] = set()
    for candidate in candidates:
        if not candidate.is_file():
            continue
        resolved = candidate.resolve()
        key = norm_path_key(resolved)
        if key in seen:
            continue
        seen.add(key)
        if has_required_posix_tools(resolved.parent):
            return resolved

    raise RuntimeError(
        "Could not locate POSIX bash.exe with required FFmpeg build tools "
        "(checked MSYS2, Git for Windows, and PATH)."
    )


def discover_or_bootstrap_make(msvc_env: dict[str, str], bash_exe: Path) -> Path:
    tools_dir = BUILD / "tools"
    tools_bin = tools_dir / "bin"
    bootstrapped_make = tools_bin / "make.exe"
    bash_dir_key = norm_path_key(bash_exe.parent)

    # Prefer make from the same POSIX usr/bin as bash_exe to avoid mixing MSYS2 runtimes.
    candidates: list[Path] = [bash_exe.parent / "make.exe"]
    which_make = shutil.which("make", path=get_env_ci(msvc_env, "PATH"))
    if which_make:
        candidates.append(Path(which_make))
    candidates.append(bootstrapped_make)

    for candidate in candidates:
        if not candidate.is_file():
            continue
        resolved = candidate.resolve()
        parent = resolved.parent
        # Reject make.exe belonging to a different MSYS2/Cygwin runtime than bash_exe.
        if is_posix_runtime_dir(parent) and norm_path_key(parent) != bash_dir_key:
            continue
        if is_gnu_make(resolved):
            return resolved

    print(f"Bootstrapping GNU Make {GNU_MAKE_VERSION} with MSVC...")
    tools_dir.mkdir(parents=True, exist_ok=True)
    archive = tools_dir / f"make-{GNU_MAKE_VERSION}.tar.gz"
    fetch_verified_archive(GNU_MAKE_URL, archive, GNU_MAKE_SHA256)

    make_source = tools_dir / f"make-{GNU_MAKE_VERSION}"
    if make_source.exists():
        shutil.rmtree(make_source)
    with tarfile.open(archive, "r:gz") as tar:
        tar.extractall(tools_dir, filter="data")

    run(
        ["cmd.exe", "/d", "/s", "/c", "build_w32.bat --without-guile"],
        cwd=make_source,
        env=msvc_env,
    )
    built_make = make_source / "WinRel/gnumake.exe"
    if not built_make.is_file():
        raise RuntimeError(f"GNU Make bootstrap did not produce {built_make}")

    tools_bin.mkdir(parents=True, exist_ok=True)
    shutil.copy2(built_make, bootstrapped_make)
    return bootstrapped_make.resolve()


def build_ffmpeg_env(msvc_env: dict[str, str], bash_exe: Path, make_exe: Path) -> dict[str, str]:
    env = dict(msvc_env)
    raw_path = get_env_ci(env, "PATH")
    cl_exe = shutil.which("cl", path=raw_path)
    if not cl_exe:
        raise RuntimeError("MSVC cl.exe must be available on PATH")

    msvc_dir = Path(cl_exe).resolve().parent
    if not (msvc_dir / "link.exe").is_file() or not (msvc_dir / "lib.exe").is_file():
        raise RuntimeError(
            f"MSVC directory {msvc_dir} is missing link.exe or lib.exe alongside cl.exe"
        )
    msvc_dir_key = norm_path_key(msvc_dir)
    bash_dir = bash_exe.parent.resolve()
    make_dir = make_exe.parent.resolve()
    bash_dir_key = norm_path_key(bash_dir)
    make_dir_key = norm_path_key(make_dir)

    windir_prefix = norm_path_key(os.environ.get("WINDIR", r"C:\Windows"))
    entries = [entry for entry in raw_path.split(os.pathsep) if entry]
    filtered: list[str] = []
    seen: set[str] = set()
    for entry in entries:
        key = norm_path_key(entry)
        # Strip bash_dir, make_dir, and any competing POSIX shell directories (e.g., Git Bash
        # usr/bin when building under MSYS2 or vice versa) so we never mix msys-2.0.dll runtimes
        # or let GNU coreutils link.exe shadow MSVC link.exe.
        if key in (bash_dir_key, make_dir_key) or key in seen:
            continue
        if key != msvc_dir_key and is_competing_posix_dir(Path(entry), windir_prefix):
            continue
        seen.add(key)
        filtered.append(entry)

    msvc_idx = -1
    first_windir_idx: int | None = None
    for idx, entry in enumerate(filtered):
        key = norm_path_key(entry)
        if key == msvc_dir_key:
            msvc_idx = idx
        if first_windir_idx is None and (
            key == windir_prefix or key.startswith(windir_prefix + os.sep)
        ):
            first_windir_idx = idx

    if msvc_idx < 0:
        filtered.insert(0, str(msvc_dir))
        msvc_idx = 0
        if first_windir_idx is not None:
            first_windir_idx += 1

    # Place bash_dir and make_dir strictly AFTER MSVC cl.exe/link.exe (so MSVC link.exe
    # beats GNU coreutils link.exe) and BEFORE Windows\System32 (so POSIX find/sort beat
    # Windows find.exe/sort.exe). Put bash_dir ahead of make_dir so bash_dir's sh.exe wins.
    if first_windir_idx is not None and first_windir_idx > msvc_idx:
        insert_at = first_windir_idx
    else:
        insert_at = msvc_idx + 1

    injected: list[str] = []
    for tool_dir in (bash_dir, make_dir):
        key = norm_path_key(tool_dir)
        if key not in seen:
            seen.add(key)
            injected.append(str(tool_dir))

    combined = filtered[:insert_at] + injected + filtered[insert_at:]
    final_path = os.pathsep.join(combined)
    set_env_ci(env, "PATH", final_path)

    for tool, expected_dir_key in (
        ("cl", msvc_dir_key),
        ("link", msvc_dir_key),
        ("lib", msvc_dir_key),
        ("sh", bash_dir_key),
    ):
        resolved = shutil.which(tool, path=final_path)
        if not resolved or norm_path_key(Path(resolved).resolve().parent) != expected_dir_key:
            raise RuntimeError(
                f"Toolchain PATH precedence check failed: {tool} resolved to {resolved}"
            )

    tmp_dir = BUILD / "tmp"
    tmp_dir.mkdir(parents=True, exist_ok=True)
    set_env_ci(env, "TMPDIR", tmp_dir.as_posix())
    set_env_ci(env, "MSYS_NO_PATHCONV", "1")
    set_env_ci(env, "MSYS2_ARG_CONV_EXCL", "*")
    set_env_ci(env, "SOURCE_DATE_EPOCH", "1789430400")
    return env


def to_posix_path(bash_exe: Path, path: Path, env: dict[str, str]) -> str:
    cygpath = bash_exe.parent / "cygpath.exe"
    if cygpath.is_file():
        result = subprocess.run(
            [str(cygpath), "-u", str(path)],
            capture_output=True,
            text=True,
            env=env,
            check=True,
        )
        converted = result.stdout.strip()
        if converted:
            return converted
    resolved = path.resolve()
    drive = resolved.drive.rstrip(":").lower()
    tail = resolved.as_posix().split(":", 1)[-1].lstrip("/")
    return f"/{drive}/{tail}" if drive else resolved.as_posix()


def normalize_installed_layout() -> list[str]:
    bin_dir = PREFIX / "bin"
    lib_dir = PREFIX / "lib"
    lib_dir.mkdir(parents=True, exist_ok=True)
    if not bin_dir.is_dir():
        raise RuntimeError(f"FFmpeg install did not create {bin_dir}")

    # FFmpeg MSVC builds install import libraries (.lib) and .def files into bin/.
    # Move import libraries into lib/ and keep bin/ limited to runtime DLLs.
    for lib_name in REQUIRED_LIBS:
        target_lib = lib_dir / lib_name
        bin_lib = bin_dir / lib_name
        if bin_lib.is_file():
            if target_lib.exists():
                target_lib.unlink()
            shutil.move(str(bin_lib), str(target_lib))

    for candidate in list(bin_dir.iterdir()):
        if not candidate.is_file():
            continue
        suffix = candidate.suffix.lower()
        if suffix == ".lib":
            destination = lib_dir / candidate.name
            if not destination.exists():
                shutil.move(str(candidate), str(destination))
            else:
                candidate.unlink()
        elif suffix in (".def", ".exp", ".pdb"):
            candidate.unlink()

    for lib_name in REQUIRED_LIBS:
        if not (lib_dir / lib_name).is_file():
            raise RuntimeError(f"Missing required MSVC import library: {lib_dir / lib_name}")

    for header in REQUIRED_HEADERS:
        if not (PREFIX / header).is_file():
            raise RuntimeError(f"Missing required FFmpeg header: {PREFIX / header}")

    dlls = sorted(
        path.name for path in bin_dir.iterdir() if path.is_file() and path.suffix.lower() == ".dll"
    )
    has_avcodec = any(re.fullmatch(r"avcodec-\d+\.dll", name, re.IGNORECASE) for name in dlls)
    has_avutil = any(re.fullmatch(r"avutil-\d+\.dll", name, re.IGNORECASE) for name in dlls)
    if not (has_avcodec and has_avutil):
        raise RuntimeError(f"Expected avcodec-*.dll and avutil-*.dll in {bin_dir}, found: {dlls}")
    unexpected = [
        name for name in dlls if not re.fullmatch(r"av(codec|util)-\d+\.dll", name, re.IGNORECASE)
    ]
    if unexpected:
        raise RuntimeError(f"Unexpected DLLs installed into {bin_dir}: {unexpected}")
    return dlls


def is_up_to_date(manifest_path: Path, expected_base: dict, source_dir: Path) -> bool:
    if not manifest_path.is_file():
        return False
    try:
        existing = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return False
    if not isinstance(existing, dict):
        return False
    if set(existing.keys()) != set(expected_base.keys()) | {"dlls"}:
        return False
    for key, expected_value in expected_base.items():
        if existing.get(key) != expected_value:
            return False

    dlls = existing.get("dlls")
    if not isinstance(dlls, list) or len(dlls) < 2 or not all(isinstance(d, str) for d in dlls):
        return False
    bin_dir = PREFIX / "bin"
    if not bin_dir.is_dir():
        return False
    actual_dlls = sorted(
        path.name for path in bin_dir.iterdir() if path.is_file() and path.suffix.lower() == ".dll"
    )
    if actual_dlls != dlls:
        return False
    for dll in dlls:
        if (bin_dir / dll).stat().st_size == 0:
            return False
    for lib_name in REQUIRED_LIBS:
        if not (PREFIX / "lib" / lib_name).is_file():
            return False
    for header in REQUIRED_HEADERS:
        if not (PREFIX / header).is_file():
            return False
    for metadata in REQUIRED_METADATA:
        if not (PREFIX / metadata).is_file():
            return False
    if not (source_dir / "ffmpeg.tar.xz").is_file():
        return False
    if not (source_dir / Path(__file__).name).is_file():
        return False
    return True


def main():
    if sys.platform != "win32":
        raise SystemExit("The Windows D3D11VA FFmpeg recipe requires Windows.")

    BUILD.mkdir(parents=True, exist_ok=True)
    source_dir = PREFIX / "sources"
    source_dir.mkdir(parents=True, exist_ok=True)

    recipe_sha256 = hashlib.sha256(Path(__file__).read_bytes()).hexdigest()
    expected_base = {
        "ffmpeg": FFMPEG,
        "d3d11va_decoder_contract": 1,
        "inputs": [list(item) for item in INPUTS],
        "configure": CONFIGURE,
        "recipe_sha256": recipe_sha256,
    }
    manifest_path = PREFIX / "build-manifest.json"
    if is_up_to_date(manifest_path, expected_base, source_dir):
        return

    msvc_env = discover_msvc_env()
    bash_exe = discover_bash()
    make_exe = discover_or_bootstrap_make(msvc_env, bash_exe)
    build_env = build_ffmpeg_env(msvc_env, bash_exe, make_exe)

    archive = source_dir / "ffmpeg.tar.xz"
    fetch_verified_archive(
        FFMPEG_URL,
        archive,
        FFMPEG_SHA256,
        os.environ.get("TUNGSTN_FFMPEG_SOURCE_ARCHIVE"),
    )

    ffmpeg_source = BUILD / f"ffmpeg-{FFMPEG}"
    if ffmpeg_source.exists():
        shutil.rmtree(ffmpeg_source)
    with tarfile.open(archive, "r:xz") as tar:
        tar.extractall(BUILD, filter="data")

    prefix_posix = to_posix_path(bash_exe, PREFIX, build_env)
    configure_cmd = shlex.join(["./configure", f"--prefix={prefix_posix}", *CONFIGURE])
    run([str(bash_exe), "-c", configure_cmd], cwd=ffmpeg_source, env=build_env)

    config_mak = (ffmpeg_source / "ffbuild/config.mak").read_text(encoding="utf-8")
    for flag in (
        "CONFIG_AV1_D3D11VA2_HWACCEL=yes",
        "CONFIG_H264_D3D11VA2_HWACCEL=yes",
        "CONFIG_HEVC_D3D11VA2_HWACCEL=yes",
        "CONFIG_VP9_D3D11VA2_HWACCEL=yes",
    ):
        if flag not in config_mak.splitlines():
            raise RuntimeError(f"FFmpeg configure did not enable required hwaccel: {flag}")

    jobs = min(os.cpu_count() or 2, 12)
    # Clean one-shot builds do not need incremental .d dependency files, and
    # native Win32 GNU Make unescapes backslashes when invoking MSYS2 sh.exe
    # for FFmpeg's MSVC -showIncludes awk filter.
    make_posix = shlex.quote(to_posix_path(bash_exe, make_exe, build_env))
    make_dep_overrides = "CCDEP= CXXDEP= ASDEP= HOSTCCDEP="
    run(
        [str(bash_exe), "-c", f"{make_posix} -j{jobs} {make_dep_overrides}"],
        cwd=ffmpeg_source,
        env=build_env,
    )

    for subdir in ("bin", "lib", "include"):
        stale = PREFIX / subdir
        if stale.exists():
            shutil.rmtree(stale)

    run(
        [str(bash_exe), "-c", f"{make_posix} install {make_dep_overrides}"],
        cwd=ffmpeg_source,
        env=build_env,
    )
    dlls = normalize_installed_layout()

    for original, destination in (
        ("COPYING.GPLv3", "COPYING.GPLv3"),
        ("LICENSE.md", "LICENSE.md"),
        ("ffbuild/config.mak", "ffmpeg-config.mak"),
        ("config.h", "ffmpeg-config.h"),
    ):
        shutil.copy2(ffmpeg_source / original, PREFIX / destination)
    shutil.copy2(__file__, source_dir / Path(__file__).name)

    manifest = {
        "ffmpeg": FFMPEG,
        "d3d11va_decoder_contract": 1,
        "dlls": dlls,
        "configure": CONFIGURE,
        "inputs": [list(item) for item in INPUTS],
        "recipe_sha256": recipe_sha256,
    }
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
