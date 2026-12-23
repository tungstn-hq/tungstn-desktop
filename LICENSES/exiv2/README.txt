Exiv2 0.28.9, https://github.com/Exiv2/exiv2/tree/v0.28.9
Copyright Exiv2 authors. GPL-2.0-or-later; see COPYING.
Bundled XMP Toolkit: Adobe BSD-style license, see COPYING-XMPSDK.

Linux and Windows use the checksum-pinned official release archives described
in desktop/scripts/stage-image-tools.py. Their statically linked dependencies
come from the pinned upstream conanfile.py: zlib 1.3.1, expat 2.6.3, brotli 1.1.0,
and inih r58. Their notices accompany this file.

Corresponding source: https://github.com/Exiv2/exiv2/archive/refs/tags/v0.28.9.tar.gz
SHA-256: 700b76b97695b2fab4ef8c79619c68ae57d09e0c130724791cafbd39e0eb4aef
The upstream source includes release workflow, CMake and Conan build instructions.
No Exiv2 source patches are applied. Tungstn's staging/build instructions are in
desktop/scripts/stage-image-tools.py in the corresponding Tungstn source tree.

macOS builds this source with static Exiv2 and system SDK zlib/expat, disabling
NLS, INIH, BMFF, Brotli, video and network readers. The official macOS archive
is not shipped because it depends on a separately installed Homebrew runtime.

Windows additionally includes the Visual Studio redistributable x64 CRT under
Microsoft's Visual Studio redistribution terms. msvc-runtime.json records the
toolset version and DLL hashes used for the particular application build.
https://learn.microsoft.com/en-us/visualstudio/releases/2022/redistribution

Engine version, archive/source hashes and build policy are included in the
runtime's provenance.json. Runtime execution never downloads dependencies.
