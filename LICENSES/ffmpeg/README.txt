FFmpeg 8.1.4 (private isolated media worker libraries)
https://ffmpeg.org/
License: GPL-3.0-or-later (configured with --enable-gpl --enable-version3 --disable-nonfree)

Source archive:
  https://ffmpeg.org/releases/ffmpeg-8.1.4.tar.xz
  SHA-256: 8155bdaf6640bfcec206d543a152832d1737a225eb64edf7d9e4f912f0f04bac

Full GPLv3 license text:
  See LICENSE (or COPYING.GPLv3 inside the staged native-video-ffmpeg/ directory
  in packaged Linux/macOS builds that bundle FFmpeg).

Local build recipes and patches:
  - Linux remote decode worker (libavcodec, libavutil, libswscale):
      Recipe: desktop/scripts/build-linux-ffmpeg.py
      Patch:  patches/ffmpeg-8.1.4-cuda-drm-lifetimes.patch
      Decoders/parsers: h264, hevc, av1, vp8, vp9 (with VA-API and NVDEC hwaccels)
  - macOS opt-in VideoToolbox H.264 encoder (libavcodec, libavutil):
      Recipe: desktop/scripts/build-macos-ffmpeg.py
      Patch:  patches/ffmpeg-8.1.4-videotoolbox-encoder.patch
      Encoder: h264_videotoolbox (native macOS encoding remains default unless
               TUNGSTN_MACOS_ENCODER=ffmpeg is set)

Build-time header inputs (Linux FFmpeg recipe, no GPU drivers bundled):
  - FFmpeg/nv-codec-headers
      Commit:  7c8e7fc751f803c672b42c37d9199c8a4f98b327 (Video Codec SDK 12.0.16)
      URL:     https://codeload.github.com/FFmpeg/nv-codec-headers/tar.gz/7c8e7fc751f803c672b42c37d9199c8a4f98b327
      SHA-256: cadb3affdbe9121e411ad5407b686f58deafe3b9b03a3d86af354453a23ebf07
      License: MIT (see LICENSES/ffmpeg/nv-codec-headers-NOTICE.txt)
  - KhronosGroup/Vulkan-Headers 1.4.369
      URL:     https://codeload.github.com/KhronosGroup/Vulkan-Headers/tar.gz/refs/tags/v1.4.369
      SHA-256: a63c6efc6f611e46aa83d65947398d548a718d3a32075e7b2238a930b3a42ced
      License: Apache-2.0 OR MIT (see LICENSES/ffmpeg/Vulkan-Headers-LICENSE.md,
               LICENSES/ffmpeg/Vulkan-Headers-MIT.txt, and LICENSES/Apache-2.0.txt)

Build tool used during Linux compilation (not distributed in binaries):
  - NASM 2.16.03 (https://www.nasm.us/pub/nasm/releasebuilds/2.16.03/nasm-2.16.03.tar.xz)
    SHA-256: 1412a1c760bbd05db026b6c0d1657affd6631cd0a63cddb6f73cc6d4aa616148

Corresponding sources, patches, config.mak, config.h, and build-manifest.json
are staged alongside FFmpeg in packaged builds and included in the companion
release source archive.
