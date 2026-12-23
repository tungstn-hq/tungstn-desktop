#!/usr/bin/env python3
"""Exercise the CUDA surface adapter with real FFmpeg references and mocked hardware.

Build the private FFmpeg first. This test opens no GPU, decoder, application or room.
"""
import os
from pathlib import Path
import shlex
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[2]
PREFIX = Path(os.environ.get("TUNGSTN_FFMPEG_PREFIX", ROOT / "target/native-video-ffmpeg")).resolve()
WORKER = ROOT / "crates/tungstn-video-decode-worker"
WRAPPED = ["av_version_info", "av_hwdevice_ctx_create_derived", "av_hwframe_ctx_alloc",
           "av_hwframe_ctx_init", "av_hwframe_get_buffer", "av_hwframe_transfer_data", "av_hwframe_map"]


def main():
    with tempfile.TemporaryDirectory(prefix="tungstn-surface-unit-") as temporary:
        executable = Path(temporary) / "cuda-surfaces-test"
        subprocess.run([
            *shlex.split(os.environ.get("CC", "cc")), "-std=c17", "-D_GNU_SOURCE", "-Wall", "-Wextra", "-Werror",
            "-I", str(PREFIX / "include"), "-I", str(WORKER / "src"),
            str(WORKER / "tests/cuda_surfaces.c"), str(WORKER / "src/cuda_surfaces.c"), str(WORKER / "src/surfaces.c"),
            *[f"-Wl,--wrap={name}" for name in WRAPPED],
            "-L", str(PREFIX / "lib"), f"-Wl,-rpath,{PREFIX / 'lib'}",
            "-lavcodec", "-lavutil", "-lswscale", "-lva", "-o", str(executable),
        ], check=True)
        for case in ["lifetime", "unavailable", "export", "transfer", "map"]:
            subprocess.run([executable, case], check=True, timeout=10)


if __name__ == "__main__":
    main()
