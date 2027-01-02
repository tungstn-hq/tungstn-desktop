<p align="center">
  <a href="https://tungstn.io">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/assets/tungstn-lockup-dark.svg" />
      <source media="(prefers-color-scheme: light)" srcset="docs/assets/tungstn-lockup-light.svg" />
      <img alt="Tungstn" src="docs/assets/tungstn-lockup-light.svg" width="360" />
    </picture>
  </a>
</p>

<p align="center">
  Encrypted Matrix community chat, Spaces, and real-time voice/video for desktop — built with Electron, React, and a local Rust backend workspace.
</p>

<p align="center">
  <a href="https://tungstn.io">Website</a> ·
  <a href="https://github.com/tungstn-hq/tungstn-desktop/releases">Releases</a> ·
  <a href="LICENSING.md">Licensing</a> ·
  <a href="CONTRIBUTING.md">Contributing</a> ·
  <a href="SECURITY.md">Security</a> ·
  <a href="docs/architecture-rules.md">Architecture</a>
</p>

<p align="center">
  <img alt="Tungstn Desktop workspace intersecting dark and light colorways" src="docs/assets/tungstn-preview-light-dark.webp" width="100%" />
</p>

---

Tungstn Desktop (`chat.tungstn.desktop`) is a free-software desktop client for the [Matrix](https://matrix.org/) protocol. An Electron 45 + React 19 interface talks over stdio JSON-RPC to a local Rust workspace powered by `matrix-sdk` and LiveKit (MatrixRTC), with isolated native worker processes handling video capture, encoding, decoding, and OS-level global shortcuts.

Tungstn is intended to remain free of charge, with no tracking, no paywalls, and no platform lock-in. That commitment sits alongside — and does not restrict — your rights under the GNU General Public License v3.

## Features

- **Encrypted chat & Spaces:** End-to-end encrypted Matrix rooms, threads, direct messages, and Spaces with multi-account support and local full-text search.
- **Rich messaging:** Markdown with syntax highlighting, custom emoji and room emoticon packs, slash commands, allowlisted link previews, and click-to-load sandboxed embeds.
- **Voice, calls & screen sharing:** Encrypted MatrixRTC / LiveKit room voice and 1:1 calls, hardware-accelerated native screen sharing (H.264 default, explicit AV1 where supported on Linux and Windows, plus native encrypted AV1 receive), and application audio capture on Linux and Windows.
- **Privacy & security:** Encrypted local storage backed by the OS keyring (no plaintext fallback), sandboxed renderer with strict CSP and IPC allowlists, automatic image metadata stripping (Exiv2), URL tracking-parameter removal (AdGuard filter), and SSRF/HTML sanitization — see [docs/SECURITY.md](docs/SECURITY.md).
- **Audio, shortcuts & customization:** Built-in and custom room soundboards, tracker audio playback (`libopenmpt`), 14 built-in dark and light color themes, 19 bundled username fonts, global voice shortcuts (Wayland portal, X11, macOS, Windows), and 8 UI languages.
- **Authentication:** Password login, token registration, OAuth 2.0, SSO, cross-signing, and recovery-key backup/restore.

> Optional or gated features: transparent window material (experimental in Settings), external GIF search (`media.gif_search_url`), and dev-only login QR generation (`VITE_TUNGSTN_QR_RENDEZVOUS_URL`).

## Supported Platforms & Downloads

Prebuilt desktop installers and companion corresponding-source archives are published on [GitHub Releases](https://github.com/tungstn-hq/tungstn-desktop/releases):

| Platform | Architecture | Package format |
| --- | --- | --- |
| Linux | `x64` | AppImage (with Chromium sandbox enabled) |
| macOS | `arm64` (Apple silicon) | DMG + updater ZIP (Developer ID notarized or FOSS ad-hoc Ed25519) |
| Windows | `x64` | NSIS installer (Authenticode per-user/machine-wide or FOSS per-user Ed25519) |

### Installing

#### Linux (x64)

Install the latest verified AppImage directly into your app drawer (verifies `SHA256SUMS.sig` with Ed25519 and the AppImage's SHA-256 digest, installs to `~/Applications/Tungstn.AppImage`, extracts the icon, and registers the `.desktop` launcher + `tungstn://` URL handler):

```sh
curl -fsSL https://raw.githubusercontent.com/tungstn-hq/tungstn-desktop/main/scripts/install-linux.sh | sh
```

Requires FUSE2 (`sudo pacman -S fuse2` on Arch, `sudo apt install libfuse2t64` on Ubuntu/Debian, `sudo dnf install fuse-libs` on Fedora). To uninstall while keeping your profile and keyring:

```sh
curl -fsSL https://raw.githubusercontent.com/tungstn-hq/tungstn-desktop/main/scripts/install-linux.sh | sh -s -- --uninstall
```

You can also download the `.AppImage` manually from [GitHub Releases](https://github.com/tungstn-hq/tungstn-desktop/releases/latest) into a writable directory (such as `~/Applications/`), run `chmod +x`, and launch it.

#### macOS (Apple silicon)

Download `Tungstn-<version>-mac-arm64.dmg` from [GitHub Releases](https://github.com/tungstn-hq/tungstn-desktop/releases/latest), open it, and drag `Tungstn Desktop.app` into `/Applications` (or a writable `~/Applications`). For ad-hoc signed FOSS releases, clear browser quarantine once after the first download:

```sh
xattr -cr "/Applications/Tungstn Desktop.app"
```

#### Windows (x64)

Download and run `Tungstn-<version>-win-x64.exe` from [GitHub Releases](https://github.com/tungstn-hq/tungstn-desktop/releases/latest). For FOSS Ed25519 releases without an Authenticode certificate, Windows SmartScreen may show a warning on the first download (**More info → Run anyway**); subsequent in-app updates are Ed25519-verified and install silently.

See [docs/releases/desktop-updates.md](docs/releases/desktop-updates.md) for automatic update modes (`Auto-update`, `Download only`, `Disable automatic updates`), manual `SHA256SUMS` verification, and profile upgrade notes. Distribution releases verify updates across all three platforms using Ed25519-signed manifests and SHA-512 digests, with optional Apple Developer ID notarization and Windows Authenticode publisher verification (via `tungstn-system-helper.exe`) controlled by explicit fail-closed signing modes.

## Architecture

```text
desktop/ (Electron 45 + React 19 + TypeScript + Vite 8 + Tailwind CSS 4)
  ├── Renderer (tungstn-app://renderer/index.html, sandboxed)
  └── Main process (preload allowlist, OS keyring safeStorage, custom protocols, updater)
        │  1. 88-byte TGBOOT01 stdin bootstrap frame (storage key + presentation/video nonces)
        │  2. Line-delimited JSON-RPC over stdio (max 64 concurrent requests)
        ▼
tungstn-node (Rust IPC bridge, command catalog, event bridge, Wayland portal shortcuts)
        │
        ▼
tungstn-core (Matrix SDK sync & E2EE, SQLCipher storage, FTS5 search, LiveKit/MatrixRTC,
              SSRF-checked HTTP, URL previews, soundboard, preferences)
        │
        ├── tungstn-system-helper      (X11/macOS/Windows global shortcuts; Windows install broker)
        ├── tungstn-video-worker       (isolated screen capture & hardware encoding)
        ├── tungstn-video-decode-worker(isolated remote video decoding via FFmpeg / D3D)
        ├── tungstn-media-presenter.node (Node-API addon for shared-surface frame presentation)
        └── exiv2 (0.28.9)             (image metadata stripping)
```

Detailed layer boundaries, Matrix SDK ownership rules, and Rust lint conventions live in [docs/architecture-rules.md](docs/architecture-rules.md).

### Tech Stack

- **Desktop shell & UI:** Electron `45.8.0`, React `19`, Zustand `5`, TypeScript `5.9`, Vite `8`, Tailwind CSS `4`, Radix UI, Lucide icons, `i18next`, `livekit-client`, `sharp`, `@adguard/tsurlfilter`, `markdown-it`, `highlight.js`, `DOMPurify`, Vitest.
- **Rust workspace:** Rust `1.101.0` (edition `2024`, Cargo resolver `3`), `matrix-sdk` (with SQLite & E2EE), LiveKit / `libwebrtc`, `tokio`, `reqwest` (`rustls` + `aws-lc-rs`), `rusqlite` (`bundled-sqlcipher`), `ammonia`, `schemars`, `zeroize`.
- **Native media & image tooling:** Pinned FFmpeg `8.1.4` (`--enable-gpl --enable-version3 --disable-nonfree`), Exiv2 `0.28.9`, PipeWire / VA-API / NVDEC (Linux), VideoToolbox / ScreenCaptureKit (macOS), WASAPI / D3D (Windows), and `libopenmpt` (`chiptune3` WASM worklet).

### Workspace Crates

The root [Cargo.toml](Cargo.toml) defines 21 workspace members under `crates/`:

| Area | Crates |
| --- | --- |
| Core & RPC | `tungstn-core`, `tungstn-node`, `tungstn-ipc-types`, `xtask` |
| Image & system integration | `tungstn-image-upload`, `tungstn-system-helper` |
| Media protocols & presentation | `tungstn-media`, `tungstn-media-worker-protocol`, `tungstn-media-presentation-protocol`, `tungstn-media-presenter-node` |
| Video workers & platform capture | `tungstn-video-worker`, `tungstn-video-decode-worker`, `tungstn-video-linux`, `tungstn-video-macos`, `tungstn-video-windows` |
| Screen audio capture | `tungstn-audio-linux`, `tungstn-audio-macos`, `tungstn-audio-windows` |
| Global shortcuts | `tungstn-shortcuts`, `tungstn-global-shortcuts-macos`, `tungstn-global-shortcuts-windows` |

Local dependency patches live under `patches/` (`libsqlite3-sys-0.40.0`, `livekit-0.13.0`, `livekit-0.13.0-native-sender-teardown.patch`, `reqwest-0.13.5`, and FFmpeg `8.1.4` patches). `Cargo.toml` also pins three companion forks: [`polyv0x/matrix-rust-sdk`](https://github.com/polyv0x/matrix-rust-sdk), [`polyv0x/rust-sdks`](https://github.com/polyv0x/rust-sdks), and [`polyv0x/cros-codecs`](https://github.com/polyv0x/cros-codecs).

## Building from Source

### Prerequisites

- **Rust:** `1.101.0` with `rustfmt` and `clippy` (pinned in [rust-toolchain.toml](rust-toolchain.toml)); `cargo-watch` for `pnpm --dir desktop electron:dev` (`cargo install --locked cargo-watch`)
- **Node.js & pnpm:** Node.js `22+` and `pnpm` `11.6.0` or newer (CI uses Node `22` and `pnpm@11.6.0`; enforced by [desktop/package.json](desktop/package.json) and `xtask`)
- **Python:** Python `3` (used to stage Exiv2 and build pinned FFmpeg; CI uses `3.13` with `.github/pillow-requirements.txt` for image qualification)
- **Optional cache maintenance:** `cargo-sweep` `0.8.0` (`cargo install --locked cargo-sweep --version 0.8.0`)

Platform-specific requirements:

- **Linux (Debian / Ubuntu):**
  ```sh
  sudo apt-get update
  sudo apt-get install -y \
    pkg-config libglib2.0-dev libx11-dev libxi-dev \
    libpipewire-0.3-dev libspa-0.2-dev \
    libva-dev libdrm-dev libgbm-dev libegl1-mesa-dev \
    clang libclang-dev python3 make gcc patch
  ```
  *(WebRTC/C++ builds require Clang `>= 21` and `libclang-dev`; see `desktop/scripts/install-linux-ci-deps.sh` for the exact CI setup.)*
- **macOS:** Apple silicon with Xcode `26.2` (see [.xcode-version](.xcode-version)).
- **Windows:** x64 MSVC toolchain (`.cargo/config.toml` sets `+crt-static` to match the `/MT` WebRTC archive).

### Setup & Development

```sh
git clone https://github.com/tungstn-hq/tungstn-desktop.git
cd tungstn-desktop

# Verify host toolchains
cargo xtask doctor

# Install desktop dependencies (30-day minimum release age policy in pnpm-workspace.yaml)
pnpm --dir desktop install --frozen-lockfile

# Launch Vite, Electron, and Rust sidecar build/watch together
pnpm --dir desktop electron:dev
```

`electron:dev` prunes oversized Cargo cache entries (if `cargo-sweep` is installed), compiles the Electron main/preload TypeScript, builds the Rust sidecars, and runs Vite on `http://localhost:5173`.

### Verification Commands

```sh
# Run both Rust and frontend verification suites
cargo xtask check

# Run Rust quality gate (stages Exiv2, builds pinned FFmpeg on Linux/macOS,
# then runs fmt, clippy, workspace tests, rustdoc with -Dwarnings, and bindings check)
cargo xtask check-rust

# Run frontend checks (fonts, formatting, URL tracking rules, generated headers,
# third-party notices, i18n keys/types, strict lint, renderer + Electron typecheck, vitest)
cargo xtask check-frontend
# equivalent:
pnpm --dir desktop check

# Regenerate TypeScript IPC bindings after changing Rust commands or DTOs
cargo test -p tungstn-node export_bindings

# Regenerate or verify bundled open-source notices (OpenMPT, npm, Cargo)
pnpm --dir desktop licenses:generate
pnpm --dir desktop licenses:check

# Prune target/ artifacts above 20 GiB (requires cargo-sweep 0.8.0)
cargo prune-cache-dry-run
cargo prune-cache
```

### Packaging Locally

```sh
cargo xtask build-linux   # Linux x64 AppImage
cargo xtask build-mac     # macOS arm64 DMG + updater ZIP
cargo xtask build-win     # Windows x64 NSIS installer
```

Set `TUNGSTN_PACKAGE_MODE=smoke` to produce an unpacked directory instead of an installer (`linux-unpacked`, `mac-arm64`, or `win-unpacked`).

On macOS, local non-distribution release builds look for a codesigning certificate named `tungstn-codesign-certificate` (override via `TUNGSTN_MAC_CODESIGN_IDENTITY` or `CSC_NAME`) and fall back to ad-hoc signing (`-`) if none is present. Official distribution builds require `TUNGSTN_DISTRIBUTION_BUILD=1` and default to Developer ID Application signing unless `TUNGSTN_MAC_SIGNING_MODE=adhoc` is set explicitly (see [docs/releases/desktop-updates.md](docs/releases/desktop-updates.md)).

## Linux Global Shortcuts (Wayland)

On Wayland, Tungstn registers global shortcuts through the `org.freedesktop.portal.GlobalShortcuts` portal using app ID `chat.tungstn`. The primary voice command IDs (defined in [desktop/shared/app-command-manifest.json](desktop/shared/app-command-manifest.json)) are:

- `chat.tungstn:voice.toggleMute` (preferred trigger `Ctrl+Shift+M`)
- `chat.tungstn:voice.toggleDeafen` (preferred trigger `Ctrl+Shift+D`)
- `chat.tungstn:voice.leaveCall` (preferred trigger `Ctrl+Shift+H`)
- `chat.tungstn:voice.pushToTalk`

Compositors such as Hyprland can bind keys directly to those global shortcut IDs. On X11, macOS, and Windows, `tungstn-system-helper` captures configured global shortcuts natively.

## Environment Variables

All runtime and local build variables are optional; user preferences are stored locally in JSON (`crates/tungstn-core/src/config.rs`).

| Variable | Scope | Purpose |
| --- | --- | --- |
| `TUNGSTN_MACOS_ENCODER` | Runtime | macOS video encoder backend: `native` (default) or `ffmpeg` (opt-in VideoToolbox). |
| `TUNGSTN_VAAPI_VPP` | Runtime | Set to `1`/`true`/`yes` to enable VA-API VPP during Linux H.264 capture. |
| `TUNGSTN_ELECTRON_DEBUG_PORT` | Dev | Remote debugging port used by `electron:dev` (default `9222`). |
| `VITE_TUNGSTN_QR_RENDEZVOUS_URL` | Dev | Enables login-screen QR code generation (`MSC4108`) in dev builds using the given rendezvous server URL. |
| `TUNGSTN_PACKAGE_MODE` | Build | `installer` (default) or `smoke` (unpacked directory). |
| `TUNGSTN_SKIP_SIDECAR_BUILD` | Build | Set to `1` to skip compiling Rust sidecars during `cargo xtask build-*`. |
| `TUNGSTN_SKIP_DESKTOP_BUILD` | Build | Set to `1` to skip rebuilding the Electron/Vite bundle during `cargo xtask build-*`. |
| `TUNGSTN_RELEASE_LTO` | Build | Enables LTO on `build-sidecars` (unset disables LTO and uses 16 codegen units for faster local builds). |
| `TUNGSTN_MAC_CODESIGN_IDENTITY` | Build | Overrides the macOS signing identity (or set `CSC_NAME`). |
| `TUNGSTN_DISTRIBUTION_BUILD` | Release CI | Set to `1` to embed release updater config and signing enforcement. |

Release signing and publishing variables (`TUNGSTN_RELEASE_REPOSITORY`, `TUNGSTN_RELEASE_PUBLIC_KEY`, `TUNGSTN_MAC_SIGNING_MODE`, `TUNGSTN_WINDOWS_SIGNING_MODE`, `TUNGSTN_WINDOWS_PUBLISHER`, `APPLE_TEAM_ID`, etc.) are documented in [docs/releases/desktop-updates.md](docs/releases/desktop-updates.md).

## Localization

Translations use `i18next` JSON v4 catalogs so contributors and Weblate can translate directly from Git (`desktop/src/i18n/locales/*/translation.json`). See [desktop/src/i18n/README.md](desktop/src/i18n/README.md) for the supported locales and local `pnpm i18n:*` commands.

## Repository Layout

```text
.
├── Cargo.toml                 # Root Rust workspace (21 crates) + vendored patches
├── crates/                    # Rust backend, IPC bridge, media workers, helpers, xtask
├── desktop/                   # Electron 45 + React 19 desktop app (pnpm workspace)
│   ├── electron/              # Main process, preload bridge, CSP, protocols, updater, notices
│   ├── public/                # Static web assets (including chiptune3 / libopenmpt)
│   ├── scripts/               # Build, staging, lint, qualification, notice & release scripts
│   ├── shared/                # Shared release validator & app command manifest
│   ├── src/                   # React renderer (app/, core/, features/, i18n/, generated/)
│   └── vendor/                # AdGuard URL tracking filter & 19 SIL OFL username fonts
├── docs/                      # Engineering, security hardening & release documentation
├── LICENSES/                  # Bundled third-party license texts & generated inventories
├── patches/                   # Local vendored Rust crates & FFmpeg patches
├── CONTRIBUTING.md            # Contribution guide & PR workflow
├── LICENSE                    # GNU General Public License v3.0
├── LICENSING.md               # Project licensing, third-party & FFmpeg policy
└── SECURITY.md                # Vulnerability reporting policy
```

## Documentation

- [CONTRIBUTING.md](CONTRIBUTING.md) — development setup, quality gates, bindings, and PR expectations
- [SECURITY.md](SECURITY.md) — how to report security vulnerabilities
- [LICENSING.md](LICENSING.md) — project license policy, third-party attributions, and FFmpeg distribution rules
- [docs/architecture-rules.md](docs/architecture-rules.md) — layer boundaries, Matrix SDK ownership, and Rust design rules
- [docs/SECURITY.md](docs/SECURITY.md) — security architecture, trust boundary, and threat model
- [docs/releases/desktop-updates.md](docs/releases/desktop-updates.md) — install/update guide and release operations runbook
- [desktop/src/i18n/README.md](desktop/src/i18n/README.md) — localization and Weblate setup
- [desktop/src/features/context-actions/README.md](desktop/src/features/context-actions/README.md) — context action menu architecture
- [desktop/vendor/url-tracking/README.md](desktop/vendor/url-tracking/README.md) — AdGuard URL tracking filter provenance and update process

## License

- **Tungstn-authored code** (including the Rust workspace in [Cargo.toml](Cargo.toml)): licensed under the **GNU General Public License v3.0 or later** (`GPL-3.0-or-later`).
- **Combined desktop application** ([desktop/package.json](desktop/package.json)): licensed under the **GNU General Public License v3.0 only** (`GPL-3.0-only`), because it incorporates Element Web-derived timeline code (`scroll-panel.tsx`) and `@adguard/tsurlfilter` under `GPL-3.0-only`.

Packaged releases ship with offline open-source notices under **Settings → About → License & Notices** and matching corresponding-source archives alongside the installers. See [LICENSE](LICENSE) and [LICENSING.md](LICENSING.md) for full details.
