import path from "node:path";
import type { BundledLicenseCategory } from "./bundled-licenses-types";

export interface ResolvedCandidate {
  filePath: string;
  rootDir: string;
}

export interface ResolvedRoots {
  isPackaged: boolean;
  resourcesPath: string;
  licensesRoot: string;
  appPath: string;
  electronDir: string;
  desktopRoot: string;
  repoRoot: string;
  execDir: string | null;
}

export interface StaticNoticeDefinition {
  id: string;
  title: string;
  category: BundledLicenseCategory;
  license: string;
  path: string;
  summary: string;
  resolveCandidates: (roots: ResolvedRoots) => ResolvedCandidate[];
}

export function repoOrLicenses(
  packagedRel: readonly string[],
  devRel: readonly string[],
  devScope: "repo" | "desktop" = "repo",
): (roots: ResolvedRoots) => ResolvedCandidate[] {
  return (roots) => {
    if (roots.isPackaged) {
      return [{ filePath: path.join(roots.licensesRoot, ...packagedRel), rootDir: roots.licensesRoot }];
    }
    const base = devScope === "repo" ? roots.repoRoot : roots.desktopRoot;
    return [{ filePath: path.join(base, ...devRel), rootDir: base }];
  };
}

export const STATIC_NOTICES: readonly StaticNoticeDefinition[] = [
  {
    id: "licensing-overview",
    title: "Tungstn Licensing & Distribution",
    category: "tungstn",
    license: "GPL-3.0-only",
    path: "LICENSING.md",
    summary: "Project licensing policy (GPL-3.0-or-later core, GPL-3.0-only combined desktop), third-party notices, FFmpeg policy, and username font attributions.",
    resolveCandidates: repoOrLicenses(["LICENSING.md"], ["LICENSING.md"]),
  },
  {
    id: "gpl-3.0",
    title: "GNU General Public License v3.0",
    category: "tungstn",
    license: "GPL-3.0-only",
    path: "LICENSE",
    summary: "Full text of the GNU General Public License, version 3 (29 June 2007), applying to Tungstn (GPL-3.0-or-later core; GPL-3.0-only combined desktop) and GPLv3 components.",
    resolveCandidates: repoOrLicenses(["LICENSE"], ["LICENSE"]),
  },
  {
    id: "element-web-scroll-panel",
    title: "Element Web ScrollPanel (Adapted)",
    category: "third-party",
    license: "GPL-3.0-only",
    path: "LICENSES/element-web-scroll-panel.txt",
    summary: "Timeline scroll panel adapted from Element Web (New Vector Ltd. / The Matrix.org Foundation C.I.C.), selected under GPL-3.0-only.",
    resolveCandidates: repoOrLicenses(
      ["LICENSES", "element-web-scroll-panel.txt"],
      ["LICENSES", "element-web-scroll-panel.txt"],
    ),
  },
  {
    id: "apache-2.0",
    title: "Apache License 2.0",
    category: "third-party",
    license: "Apache-2.0",
    path: "LICENSES/Apache-2.0.txt",
    summary: "Apache-2.0 terms covering livekit-client, sharp, class-variance-authority, patches/livekit-0.13.0, patches/reqwest-0.13.5, Vulkan-Headers, and Apache-licensed dependencies.",
    resolveCandidates: repoOrLicenses(["LICENSES", "Apache-2.0.txt"], ["LICENSES", "Apache-2.0.txt"]),
  },
  {
    id: "lgpl-3.0",
    title: "GNU Lesser General Public License v3.0",
    category: "third-party",
    license: "LGPL-3.0-or-later",
    path: "LICENSES/LGPL-3.0-or-later.txt",
    summary: "GNU Lesser General Public License v3.0 terms covering @img/sharp-libvips-* and its LGPLv3 bundled image codecs.",
    resolveCandidates: repoOrLicenses(
      ["LICENSES", "LGPL-3.0-or-later.txt"],
      ["LICENSES", "LGPL-3.0-or-later.txt"],
    ),
  },
  {
    id: "sharp-libvips",
    title: "sharp & sharp-libvips Native Codecs",
    category: "third-party",
    license: "Apache-2.0 AND LGPL-3.0-or-later",
    path: "LICENSES/sharp-libvips/README.txt",
    summary: "sharp 0.35.5 (Apache-2.0) and @img/sharp-libvips-* 1.3.4 (LGPL-3.0-or-later) inventory of bundled native image libraries (libvips 8.18.7, aom, cairo, glib, harfbuzz, heif, mozjpeg, librsvg, webp, and more).",
    resolveCandidates: repoOrLicenses(
      ["LICENSES", "sharp-libvips", "README.txt"],
      ["LICENSES", "sharp-libvips", "README.txt"],
    ),
  },
  {
    id: "livekit-rust",
    title: "LiveKit Rust SDK 0.13.0 (Patched)",
    category: "third-party",
    license: "Apache-2.0",
    path: "LICENSES/livekit-rust/NOTICE.txt",
    summary: "Vendored livekit 0.13.0 facade and pinned polyv0x/rust-sdks fork with per-participant E2EE key rings and fail-closed data-channel encryption.",
    resolveCandidates: repoOrLicenses(
      ["LICENSES", "livekit-rust", "NOTICE.txt"],
      ["LICENSES", "livekit-rust", "NOTICE.txt"],
    ),
  },
  {
    id: "reqwest-patched",
    title: "reqwest 0.13.5 (Patched)",
    category: "third-party",
    license: "MIT OR Apache-2.0",
    path: "LICENSES/reqwest/NOTICE.txt",
    summary: "Vendored reqwest 0.13.5 HTTP client adding opt-in request_body_policy for SSRF URL checks and bounded streaming bodies, with verbatim MIT notice.",
    resolveCandidates: repoOrLicenses(
      ["LICENSES", "reqwest", "NOTICE.txt"],
      ["LICENSES", "reqwest", "NOTICE.txt"],
    ),
  },
  {
    id: "libsqlite3-sys-patched",
    title: "libsqlite3-sys 0.40.0 (Patched)",
    category: "third-party",
    license: "MIT",
    path: "LICENSES/libsqlite3-sys/NOTICE.txt",
    summary: "Vendored libsqlite3-sys 0.40.0 SQLCipher bindings pinning sqlcipher-src 421.0.0 and adding an opt-in aws-lc-rs crypto provider for Windows builds, with verbatim MIT notice.",
    resolveCandidates: repoOrLicenses(
      ["LICENSES", "libsqlite3-sys", "NOTICE.txt"],
      ["LICENSES", "libsqlite3-sys", "NOTICE.txt"],
    ),
  },
  {
    id: "exiv2-readme",
    title: "Exiv2 & Bundled Image Tools Overview",
    category: "third-party",
    license: "GPL-2.0-or-later",
    path: "LICENSES/exiv2/README.txt",
    summary: "Exiv2 0.28.9 provenance, static dependency inventory (zlib, expat, brotli, inih), Windows MSVC CRT note, and corresponding source details.",
    resolveCandidates: repoOrLicenses(["LICENSES", "exiv2", "README.txt"], ["LICENSES", "exiv2", "README.txt"]),
  },
  {
    id: "exiv2-copying",
    title: "Exiv2 License",
    category: "third-party",
    license: "GPL-2.0-or-later",
    path: "LICENSES/exiv2/COPYING",
    summary: "GNU General Public License v2.0 terms for Exiv2.",
    resolveCandidates: repoOrLicenses(["LICENSES", "exiv2", "COPYING"], ["LICENSES", "exiv2", "COPYING"]),
  },
  {
    id: "exiv2-xmpsdk",
    title: "Exiv2 XMP Toolkit (Adobe BSD)",
    category: "third-party",
    license: "BSD-3-Clause",
    path: "LICENSES/exiv2/COPYING-XMPSDK",
    summary: "Adobe BSD-style license notice for the XMP Toolkit bundled with Exiv2.",
    resolveCandidates: repoOrLicenses(["LICENSES", "exiv2", "COPYING-XMPSDK"], ["LICENSES", "exiv2", "COPYING-XMPSDK"]),
  },
  {
    id: "exiv2-expat",
    title: "Expat (via Exiv2)",
    category: "third-party",
    license: "MIT",
    path: "LICENSES/exiv2/COPYING-expat",
    summary: "MIT license notice for Expat 2.6.3 linked by Exiv2.",
    resolveCandidates: repoOrLicenses(["LICENSES", "exiv2", "COPYING-expat"], ["LICENSES", "exiv2", "COPYING-expat"]),
  },
  {
    id: "exiv2-zlib",
    title: "zlib (via Exiv2)",
    category: "third-party",
    license: "Zlib",
    path: "LICENSES/exiv2/LICENSE-zlib",
    summary: "zlib license notice for zlib 1.3.1 linked by Exiv2.",
    resolveCandidates: repoOrLicenses(["LICENSES", "exiv2", "LICENSE-zlib"], ["LICENSES", "exiv2", "LICENSE-zlib"]),
  },
  {
    id: "exiv2-brotli",
    title: "Brotli (via Exiv2)",
    category: "third-party",
    license: "MIT",
    path: "LICENSES/exiv2/LICENSE-brotli",
    summary: "MIT license notice for Brotli 1.1.0 linked by Exiv2.",
    resolveCandidates: repoOrLicenses(["LICENSES", "exiv2", "LICENSE-brotli"], ["LICENSES", "exiv2", "LICENSE-brotli"]),
  },
  {
    id: "exiv2-inih",
    title: "inih (via Exiv2)",
    category: "third-party",
    license: "BSD-3-Clause",
    path: "LICENSES/exiv2/LICENSE-inih",
    summary: "BSD-3-Clause license notice for inih r58 linked by Exiv2.",
    resolveCandidates: repoOrLicenses(["LICENSES", "exiv2", "LICENSE-inih"], ["LICENSES", "exiv2", "LICENSE-inih"]),
  },
  {
    id: "ffmpeg-readme",
    title: "FFmpeg 8.1.4 (Isolated Media Worker)",
    category: "native-media",
    license: "GPL-3.0-or-later",
    path: "LICENSES/ffmpeg/README.txt",
    summary: "Pinned FFmpeg 8.1.4 build provenance (--enable-gpl --enable-version3 --disable-nonfree), local patches, and corresponding source checksums for Linux decode and opt-in macOS VideoToolbox encode.",
    resolveCandidates: repoOrLicenses(["LICENSES", "ffmpeg", "README.txt"], ["LICENSES", "ffmpeg", "README.txt"]),
  },
  {
    id: "ffmpeg-nv-codec-headers",
    title: "FFmpeg nv-codec-headers",
    category: "native-media",
    license: "MIT",
    path: "LICENSES/ffmpeg/nv-codec-headers-NOTICE.txt",
    summary: "MIT header license notices for NVIDIA Video Codec SDK 12.0.16 (NVENC API 12.1) interface headers used by Linux FFmpeg and Tungstn's native Linux/Windows NVENC encoding bindings (dynamically loaded at runtime; no GPU drivers or SDK sample code bundled).",
    resolveCandidates: repoOrLicenses(
      ["LICENSES", "ffmpeg", "nv-codec-headers-NOTICE.txt"],
      ["LICENSES", "ffmpeg", "nv-codec-headers-NOTICE.txt"],
    ),
  },
  {
    id: "ffmpeg-vulkan-headers",
    title: "Khronos Vulkan-Headers 1.4.369",
    category: "native-media",
    license: "Apache-2.0 OR MIT",
    path: "LICENSES/ffmpeg/Vulkan-Headers-LICENSE.md",
    summary: "Khronos Group license summary for Vulkan-Headers 1.4.369 build headers used by Linux FFmpeg.",
    resolveCandidates: repoOrLicenses(
      ["LICENSES", "ffmpeg", "Vulkan-Headers-LICENSE.md"],
      ["LICENSES", "ffmpeg", "Vulkan-Headers-LICENSE.md"],
    ),
  },
  {
    id: "ffmpeg-vulkan-headers-mit",
    title: "Khronos Vulkan-Headers MIT Text",
    category: "native-media",
    license: "MIT",
    path: "LICENSES/ffmpeg/Vulkan-Headers-MIT.txt",
    summary: "MIT license text accompanying Khronos Vulkan-Headers 1.4.369.",
    resolveCandidates: repoOrLicenses(
      ["LICENSES", "ffmpeg", "Vulkan-Headers-MIT.txt"],
      ["LICENSES", "ffmpeg", "Vulkan-Headers-MIT.txt"],
    ),
  },
  {
    id: "webrtc-readme",
    title: "WebRTC Native Libraries (webrtc-a6e44487)",
    category: "native-media",
    license: "BSD-3-Clause",
    path: "LICENSES/webrtc/README.txt",
    summary: "Pinned prebuilt WebRTC archives (Chromium 152.0.7977.54), Linux sender teardown patch, and companion webrtc/LICENSE.md source details.",
    resolveCandidates: repoOrLicenses(["LICENSES", "webrtc", "README.txt"], ["LICENSES", "webrtc", "README.txt"]),
  },
  {
    id: "chiptune3",
    title: "chiptune3",
    category: "audio",
    license: "MIT",
    path: "chiptune3/LICENSE",
    summary: "MIT license for the bundled chiptune3 tracker audio wrapper. See sibling libopenmpt entry for the full OpenMPT BSD-3-Clause license and credits.",
    resolveCandidates: (roots) => (
      roots.isPackaged
        ? [
          { filePath: path.join(roots.appPath, "dist", "chiptune3", "LICENSE"), rootDir: roots.appPath },
          {
            filePath: path.resolve(roots.electronDir, "..", "dist", "chiptune3", "LICENSE"),
            rootDir: path.resolve(roots.electronDir, ".."),
          },
          { filePath: path.join(roots.licensesRoot, "chiptune3", "LICENSE"), rootDir: roots.licensesRoot },
        ]
        : [{ filePath: path.join(roots.desktopRoot, "public", "chiptune3", "LICENSE"), rootDir: roots.desktopRoot }]
    ),
  },
  {
    id: "libopenmpt",
    title: "libopenmpt (OpenMPT)",
    category: "audio",
    license: "BSD-3-Clause",
    path: "LICENSES/openmpt/LICENSE.txt",
    summary: "Verbatim BSD-3-Clause license text and upstream credits exported directly from the bundled libopenmpt 0.8.7+r25325.pkg WASM worklet.",
    resolveCandidates: repoOrLicenses(
      ["LICENSES", "openmpt", "LICENSE.txt"],
      ["LICENSES", "openmpt", "LICENSE.txt"],
    ),
  },
  {
    id: "adguard-tsurlfilter",
    title: "@adguard/tsurlfilter & @adguard/scriptlets",
    category: "url-tracking",
    license: "GPL-3.0-only",
    path: "LICENSES/AdGuard-tsurlfilter-GPL-3.0.txt",
    summary: "GPL-3.0-only license text accompanying runtime @adguard/tsurlfilter 6.1.0 and transitive @adguard/scriptlets 2.6.0.",
    resolveCandidates: repoOrLicenses(
      ["LICENSES", "AdGuard-tsurlfilter-GPL-3.0.txt"],
      ["LICENSES", "AdGuard-tsurlfilter-GPL-3.0.txt"],
    ),
  },
  {
    id: "url-tracking-license",
    title: "AdGuard URL Tracking Filter License",
    category: "url-tracking",
    license: "GPL-3.0-only",
    path: "url-tracking/LICENSE",
    summary: "Upstream GNU General Public License v3.0 for the vendored AdGuard URL Tracking filter.",
    resolveCandidates: repoOrLicenses(["url-tracking", "LICENSE"], ["vendor", "url-tracking", "LICENSE"], "desktop"),
  },
  {
    id: "url-tracking-readme",
    title: "AdGuard URL Tracking Filter Notes",
    category: "url-tracking",
    license: "GPL-3.0-only",
    path: "url-tracking/README.md",
    summary: "Filter provenance, snapshot metadata, and rule exclusions for the bundled AdGuard URL Tracking filter.",
    resolveCandidates: repoOrLicenses(["url-tracking", "README.md"], ["vendor", "url-tracking", "README.md"], "desktop"),
  },
];
