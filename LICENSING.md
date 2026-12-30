# Tungstn licensing and distribution

## Project license

Unless explicitly marked otherwise, Tungstn-authored code is licensed under the
GNU General Public License, version 3 or (at your option) any later version
(`GPL-3.0-or-later`). The complete license is in [LICENSE](LICENSE). The software
is provided without any warranty, including the implied warranties of
merchantability or fitness for a particular purpose.

Copyright remains with the respective authors. Existing file-specific notices
and third-party licenses take precedence for those materials; retain the
[Apache-2.0 terms](LICENSES/Apache-2.0.txt) and applicable attribution for
third-party dependencies incorporated under that license.

The Rust workspace declares `GPL-3.0-or-later`. The combined desktop application
currently declares `GPL-3.0-only`: the Element-derived timeline component below
and the AdGuard filtering library permit GPL version 3, without an option to
use later GPL versions. Tungstn's broader grant for its own code does not extend
those components' permissions.

Tungstn is intended to remain free of charge. This is a project commitment, not
a restriction on recipients: the GPL permits commercial use and redistribution
subject to its terms.

## Bundled third-party notices

In-app offline acknowledgements are available in **Settings → About → License &
Notices** and backed by the files under `LICENSES/` (bundled into packaged apps
under `resources/licenses/LICENSES/`). Machine-generated runtime dependency
inventories are tracked in [third-party-npm.json](LICENSES/third-party-npm.json)
and [third-party-cargo.json](LICENSES/third-party-cargo.json) (updated with
`pnpm --dir desktop licenses:generate`).

Notable directly bundled or patched third-party components include:

- **Element Web timeline code:**
  [scroll-panel.tsx](desktop/src/features/timeline/components/messages/scroll-panel.tsx)
  and its extracted sibling modules
  (`scroll-panel-timer.ts`, `scroll-panel-prevent-shrinking.ts`,
  `scroll-panel-scroll-state.ts`, `scroll-panel-unfill.ts`,
  `scroll-panel-shell.tsx`, and `scroll-panel-types.ts`) contain code adapted
  from Element Web's ScrollPanel (ported 2026-05-30; split 2026-06-28).
  Copyright 2024 New Vector Ltd.; copyright 2015–2022 The Matrix.org Foundation
  C.I.C. The upstream notice offers
  `AGPL-3.0-only OR GPL-3.0-only OR LicenseRef-Element-Commercial`; Tungstn uses
  the `GPL-3.0-only` option. Preserve attribution for derived portions when
  extracting or refactoring these components. Modifications are described in
  the source headers and summarized in
  [LICENSES/element-web-scroll-panel.txt](LICENSES/element-web-scroll-panel.txt).
  The selected license text is [LICENSE](LICENSE).
- **chiptune3 and libopenmpt:** the bundled player retains its
  [MIT license notice](desktop/public/chiptune3/LICENSE). The embedded
  `libopenmpt` WASM build (`0.8.7+r25325.pkg`) is licensed under the OpenMPT
  BSD-3-Clause terms; its verbatim version, license text, and credits extracted
  from the shipped worklet live in [LICENSES/openmpt/LICENSE.txt](LICENSES/openmpt/LICENSE.txt).
- **AdGuard URL cleanup:** the vendored AdGuard URL Tracking filter retains its
  [upstream GPL license](desktop/vendor/url-tracking/LICENSE). The runtime
  `@adguard/tsurlfilter` `6.1.0` library (`GPL-3.0-only`) and its transitive
  `@adguard/scriptlets` `2.6.0` dependency (`GPL-3.0-only`) by Adguard Software
  Ltd. accompany the desktop distribution with
  [LICENSES/AdGuard-tsurlfilter-GPL-3.0.txt](LICENSES/AdGuard-tsurlfilter-GPL-3.0.txt).
  Preserve the pinned dependency sources in corresponding source. Filter
  provenance, exclusions, and update instructions are in the
  [vendor README](desktop/vendor/url-tracking/README.md).
- **Exiv2 image metadata tooling:** Exiv2 `0.28.9` (`GPL-2.0-or-later`), its
  bundled Adobe XMP Toolkit (`BSD-3-Clause`-style), and its statically linked
  dependencies (`zlib 1.3.1`, `expat 2.6.3`, `brotli 1.1.0`, `inih r58`) are
  documented with full license texts under [LICENSES/exiv2/](LICENSES/exiv2/README.txt).
  Windows builds additionally redistribute the Visual Studio 2022 x64 CRT DLLs
  per Microsoft's redistribution terms (recorded in `msvc-runtime.json`).
- **sharp and libvips:** `sharp` `0.35.5` (`Apache-2.0`) uses prebuilt
  `@img/sharp-libvips-*` `1.3.4` native libraries (`LGPL-3.0-or-later`) on
  Linux and macOS, and `@img/sharp-win32-x64` `0.35.5`
  (`Apache-2.0 AND LGPL-3.0-or-later`, which bundles libvips directly) on
  Windows, shipping libvips `8.18.7` and its transitive C/Rust codecs; see
  [LICENSES/sharp-libvips/README.txt](LICENSES/sharp-libvips/README.txt) and
  [LICENSES/LGPL-3.0-or-later.txt](LICENSES/LGPL-3.0-or-later.txt).
- **Patched `electron-updater`:** runtime `electron-updater` `6.8.12` (`MIT`)
  carries a local patch in
  [desktop/patches/electron-updater@6.8.12.patch](desktop/patches/electron-updater@6.8.12.patch)
  (recorded in [third-party-npm.json](LICENSES/third-party-npm.json)).
- **Patched LiveKit Rust SDK & WebRTC:** the vendored `livekit` `0.13.0` facade
  in [patches/livekit-0.13.0/](patches/livekit-0.13.0/TUNGSTN.md) (from
  `polyv0x/rust-sdks` commit `26f53ea4239f1f885450a816d8f2947654357e0f`) retains
  its Apache-2.0 license and copyright notices (bundled summary in
  [LICENSES/livekit-rust/NOTICE.txt](LICENSES/livekit-rust/NOTICE.txt)).
  Native WebRTC archives (`webrtc-a6e44487` / Chromium `152.0.7977.54`, plus the
  Linux sender teardown patch in
  [patches/livekit-0.13.0-native-sender-teardown.patch](patches/livekit-0.13.0-native-sender-teardown.patch))
  are documented in [LICENSES/webrtc/README.txt](LICENSES/webrtc/README.txt).
- **Patched `reqwest`:** the vendored `reqwest` `0.13.5` crate in
  `patches/reqwest-0.13.5/` (`MIT OR Apache-2.0`) adds an opt-in
  `request_body_policy` for SSRF URL checks and bounded decoded streams; see
  [LICENSES/reqwest/NOTICE.txt](LICENSES/reqwest/NOTICE.txt).
- **Patched `libsqlite3-sys`:** the vendored `libsqlite3-sys` `0.40.0` crate in
  [patches/libsqlite3-sys-0.40.0/](patches/libsqlite3-sys-0.40.0/TUNGSTN.md)
  (`MIT`) retains `sqlcipher-src =421.0.0` (SQLCipher 4.21.0 / SQLite 3.54.1,
  preserving the `RUSTSEC-2026-0502` fix) and adds an opt-in
  `bundled-sqlcipher-aws-lc` provider backed by `aws-lc-rs` for Windows
  SQLCipher builds; see
  [LICENSES/libsqlite3-sys/NOTICE.txt](LICENSES/libsqlite3-sys/NOTICE.txt).
- **Pinned FFmpeg & codec headers:** Linux (and opt-in macOS VideoToolbox)
  builds use FFmpeg `8.1.4` (`GPL-3.0-or-later`), built on Linux with pinned
  `nv-codec-headers` (`MIT`) and `Vulkan-Headers` `1.4.369` (`Apache-2.0 OR MIT`);
  see [LICENSES/ffmpeg/README.txt](LICENSES/ffmpeg/README.txt) and the FFmpeg
  policy section below.
- **Native NVIDIA NVENC bindings (`crates/tungstn-nvenc`):** Tungstn's native
  Linux and Windows NVENC hardware encoder crate (`crates/tungstn-nvenc`) and
  Linux dynamic CUDA interop (`crates/tungstn-video-linux`) use clean-room Rust
  FFI declarations derived exclusively from the pinned MIT-licensed
  `FFmpeg/nv-codec-headers` commit `7c8e7fc751f803c672b42c37d9199c8a4f98b327`
  (NVIDIA Video Codec SDK `12.0.16` / NVENC API `12.1`; see
  [LICENSES/ffmpeg/nv-codec-headers-NOTICE.txt](LICENSES/ffmpeg/nv-codec-headers-NOTICE.txt)
  and `nv-codec-headers-7c8e7fc7.tar.gz` in
  [desktop/scripts/desktop-source-inputs.json](desktop/scripts/desktop-source-inputs.json)).
  All NVIDIA and Vulkan driver libraries are loaded dynamically at runtime
  (`dlopen("libnvidia-encode.so.1")` / `dlopen("libcuda.so.1")` /
  `dlopen("libvulkan.so.1")` on Linux; `LoadLibraryExW("nvEncodeAPI64.dll",
  LOAD_LIBRARY_SEARCH_SYSTEM32)` on Windows) with zero static or dynamic
  link-time dependencies (`DT_NEEDED` / PE import table entries). Zero NVIDIA
  Video Codec SDK sample code is copied, and zero NVIDIA drivers or CUDA
  toolkit components are bundled or redistributed.
- **Electron & Chromium runtime:** packaged releases ship with
  `LICENSE.electron.txt` (`MIT`) and `LICENSES.chromium.html` alongside the
  Electron runtime (`45.8.0`).

Other dependencies — including `matrix-sdk` (`polyv0x/matrix-rust-sdk`),
`cros-codecs` (`polyv0x/cros-codecs`), `cros-libva`, `pipewire-rs`, Rust crates,
npm packages, fonts, and media libraries — retain their respective licenses.
Preserve their applicable notices and source obligations in releases.

## Release distribution

For each distributed binary, provide the corresponding source for the covered
work, including exact dependency revisions, local patches, and scripts needed
to build and install it, as required by GPLv3. For downloads, make matching
source available alongside the binaries with clear links. An unpinned link to
the current repository is not a substitute for the source of a released build.

Release CI automates companion archive creation via
[desktop/scripts/collect-desktop-sources.py](desktop/scripts/collect-desktop-sources.py),
[desktop/scripts/desktop-source-inputs.json](desktop/scripts/desktop-source-inputs.json),
and [desktop/scripts/verify-desktop-package.mjs](desktop/scripts/verify-desktop-package.mjs),
publishing `Tungstn-<version>-source.tar.gz`,
`sources-and-notices-<platform>-<arch>.tar.gz`, and `provenance.json` alongside
each platform installer. The desktop packaging configuration also bundles this
document, the GPL text, and the contents of `LICENSES/`.

## FFmpeg policy

Tungstn uses a pinned upstream FFmpeg `8.1.4` release for isolated native video
decoding on Linux (`desktop/scripts/build-linux-ffmpeg.py`, patched with
[patches/ffmpeg-8.1.4-cuda-drm-lifetimes.patch](patches/ffmpeg-8.1.4-cuda-drm-lifetimes.patch))
and an opt-in macOS FFmpeg/VideoToolbox H.264 encoder
(`desktop/scripts/build-macos-ffmpeg.py`, patched with
[patches/ffmpeg-8.1.4-videotoolbox-encoder.patch](patches/ffmpeg-8.1.4-videotoolbox-encoder.patch)).
Native macOS encoding remains the default (`TUNGSTN_MACOS_ENCODER=native`) until
parity is qualified.

- Use an explicit dependency allowlist and `--enable-gpl --enable-version3`.
- Do not use `--enable-nonfree` or distribute incompatible optional components.
- Compatible versions of x264/x265 are permitted as software encoding fallbacks;
  they are not required for H.264/HEVC decoding. Qualify each codec end to end
  before advertising it, including negotiation and E2EE support.
- Preserve FFmpeg and codec-library notices, sources, patches, and build recipes.
- Keep FFmpeg in the media worker to isolate its ABI and failures. Shared
  libraries are an engineering choice; process separation is not a license
  exemption.
- Use the reviewed FFmpeg VA-API and NVDEC/NVENC backends. Do not bundle NVIDIA
  drivers or copy SDK sample implementations under unrelated terms. Review the
  exact headers, driver interfaces, and binary dependencies that are shipped.

Copyright licenses do not establish codec patent clearance. Free-of-charge
distribution does not by itself settle H.264/HEVC patent questions; assess the
actual distribution and relevant jurisdictions separately.

References: [GPLv3](https://www.gnu.org/licenses/gpl-3.0.html),
[FFmpeg licensing](https://ffmpeg.org/doxygen/trunk/md_LICENSE.html),
[FFmpeg legal guidance](https://ffmpeg.org/legal.html), and
[Apache/GPL compatibility](https://www.apache.org/licenses/GPL-compatibility.html).

## Username fonts

The nineteen decorative name fonts in `desktop/vendor/username-fonts/` (Bungee,
Bangers, Pixelify Sans, Rubik Glitch, Rubik Wet Paint, Creepster, Pirata One,
Pacifico, Audiowide, Righteous, Kalam, Rye, Berkshire Swash, Fredoka, Monoton,
Limelight, Lilita One, Rubik Puddles, and Rubik Moonrocks) are distributed
unmodified under SIL Open Font License 1.1.
Each directory retains its copyright and full `OFL.txt`; `manifest.json` records
the immutable Google Fonts revision, original filenames, hashes, sizes, and
Reserved Font Name notices. The font files retain their OFL terms. These notices
are included in packaged applications under `licenses/username-fonts/`.
