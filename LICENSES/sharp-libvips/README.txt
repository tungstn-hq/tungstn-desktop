sharp 0.35.5 & sharp-libvips 1.3.4
https://sharp.pixelplumbing.com
https://github.com/lovell/sharp
https://github.com/lovell/sharp-libvips

Author: Lovell Fuller and contributors
Licenses:
  - sharp 0.35.5 / @img/sharp-linux-x64 0.35.5 / @img/sharp-darwin-arm64 0.35.5:
      Apache-2.0 (see LICENSES/Apache-2.0.txt)
  - @img/sharp-libvips-linux-x64 1.3.4 / @img/sharp-libvips-darwin-arm64 1.3.4:
      LGPL-3.0-or-later (see LICENSES/LGPL-3.0-or-later.txt)
  - @img/sharp-win32-x64 0.35.5 (bundles libvips directly on Windows):
      Apache-2.0 AND LGPL-3.0-or-later (see LICENSES/Apache-2.0.txt and
      LICENSES/LGPL-3.0-or-later.txt)

Pinned upstream source archives (see desktop/scripts/desktop-source-inputs.json):
  - sharp-0.35.5.tar.gz
      SHA-256: d600bcbdd550ea096a384391a474907e6aa8138f97ea472bf5228b07ae75f779
  - sharp-libvips-1.3.4.tar.gz
      SHA-256: a8e96acb479c9bc1a5b7950f8f25aa6c8e1ef3a19755b45cf2f00d506aeaccc0
  - build-win64-mxe-8.18.7.tar.gz
      SHA-256: 6e3c03a6af46f06f15495d72d116ceeb0c91faa2bdd7a8f31ffb811a74458fbd

Bundled third-party native libraries in sharp-libvips 1.3.4 (per upstream
versions.properties and THIRD-PARTY-NOTICES.md):
  - aom 3.15.1            BSD-2-Clause + Alliance for Open Media Patent License 1.0
  - archive 3.8.9         BSD-2-Clause (libarchive)
  - cairo 1.18.6          MPL-2.0
  - cgif 0.5.4            MIT
  - exif 0.6.26           LGPL-3.0-or-later (libexif)
  - expat 2.8.5           MIT
  - ffi 3.8.0             MIT (libffi)
  - fontconfig 2.18.3     fontconfig license (BSD-like)
  - freetype 2.14.3       FreeType License (FTL, BSD-like)
  - fribidi 1.0.17        LGPL-3.0-or-later
  - glib 2.90.0           LGPL-3.0-or-later
  - harfbuzz 14.5.0       MIT
  - heif 1.23.5           LGPL-3.0-or-later (libheif)
  - highway 1.4.0         Apache-2.0 / BSD-3-Clause
  - imagequant 2.4.1      BSD-2-Clause (libimagequant)
  - lcms 2.19.1           MIT
  - libnsgif              MIT (included per sharp-libvips notices)
  - mozjpeg 0826579       Zlib / IJG / BSD-3-Clause
  - pango 1.58.2          LGPL-3.0-or-later
  - pixman 0.46.4         MIT
  - png 1.6.58            libpng License
  - proxy-libintl 0.5     LGPL-3.0-or-later
  - rsvg 2.63.2           LGPL-3.0-or-later (librsvg)
  - tiff 4.7.2            libtiff License (BSD-like)
  - uhdr 2.0.2            Apache-2.0 (libultrahdr)
  - vips 8.18.7           LGPL-3.0-or-later (libvips)
  - webp 1.6.0            BSD-3-Clause (libwebp)
  - xml2 2.15.4           MIT (libxml2)
  - zlib-ng 2.3.3         Zlib

Per upstream sharp-libvips README, use of libraries under LGPLv3 is via the
"any later version" clause of LGPLv2 or LGPLv2.1. Exact pinned source tarballs
and patches for all bundled libvips dependencies are shipped in the companion
sources-and-notices-<platform>-<arch>.tar.gz release archive.
