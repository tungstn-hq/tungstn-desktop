# Security Architecture & Threat Model

> **Reporting a vulnerability?** See the root [SECURITY.md](../SECURITY.md) for private disclosure instructions.

This document describes Tungstn Desktop's trust boundary, active security controls, data-at-rest encryption model, and release integrity guarantees across its Electron 45 shell and local Rust sidecar workspace (`tungstn-node` over stdio JSON-RPC, supervising isolated media and shortcut workers).

## Scope

- **Backend:** Rust workspace crates under `crates/` (especially `crates/tungstn-core/`, `crates/tungstn-node/`, and isolated media/helper workers) plus local patches in `patches/`
- **Frontend & Shell:** Electron main/preload process in `desktop/electron/` and React renderer in `desktop/src/`
- **Packaging & Release:** `desktop/package.json` (`electron-builder`), `desktop/scripts/after-pack.cjs`, `desktop/scripts/verify-desktop-package.mjs`, `desktop/shared/desktop-release.cjs`, and workspace `Cargo.toml`

## Trust Boundary & Startup Controls

### Electron Renderer ↔ Main Process

- The main `BrowserWindow` (`desktop/electron/window.ts`) and Windows screen-share picker `WebContentsView` (`desktop/electron/windows-screen-share-picker.ts`) run with `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, `spellcheck: false`, and `webSecurity: true`.
- Unsolicited Chromium/Electron background networking is locked down at both process and session layers:
  - `desktop/electron/chromium-flags.ts` applies `--disable-background-networking`, `--disable-component-update`, `--disable-domain-reliability`, `--no-pings`, and `--media-router=0` (stripping pre-existing overrides first) and disables `NetworkErrorLogging`, `Reporting`, `AutofillServerCommunication`, `OptimizationHints`, `DialMediaRouteProvider`, `GlobalMediaControlsCastStartStop`, and `SpeculativePreconnect` via `--disable-features`, while preserving `WebRtcHideLocalIpsWithMdns` and TLS certificate validation.
  - `disableSessionBackgroundNetworking` (`desktop/electron/security.ts`) disables spellchecking (and clears spellcheck languages on Windows/Linux to prevent `.bdic` dictionary downloads from `redirector.gvt1.com`) globally via `app.on("session-created")` before `app.whenReady()`, explicitly on `session.defaultSession` (`desktop/electron/main.ts`), and on the isolated picker session (`desktop/electron/windows-screen-share-picker.ts`).
  - `desktop/src/shared/emoji-picker.tsx` and `desktop/src/features/timeline/components/composer/hooks/native-emoji-autocomplete.ts` explicitly lock `emoji-mart` to offline assets (`data`, `set="native"`, `locale="en"`) so neither component nor search-index initialization can fall back to `cdn.jsdelivr.net`.
- Packaged builds load the renderer from a custom privileged scheme (`tungstn-app://renderer/index.html`, defined in `desktop/electron/security.ts` and `desktop/electron/app-protocol.ts`) rather than `file://`. Development builds constrain trust strictly to `http://localhost:5173`.
- Privileged IPC handlers validate the live main window, main frame, and exact trusted document URL via `createAppSenderValidator` (`desktop/electron/security.ts`).
- `desktop/electron/preload.ts` exposes a narrow `window.electronAPI` surface with no raw `ipcRenderer` access. Invoke and push channels are checked against `desktop/electron/ipc-allowlist.ts`, and core sidecar command IDs are checked against the generated `desktop/electron/core-command-ids.ts` allowlist (`297` public commands; `28` internal/private commands are blocked from direct renderer invocation).
- External navigation via `open-external` checks an explicit URL protocol allowlist (`http:`, `https:`, `mailto:`, `tel:`, `matrix:`) in `desktop/electron/security.ts`; the renderer has no arbitrary shell execution surface.
- Renderer Content Security Policy is defined in `desktop/electron/renderer-csp.ts` and enforced alongside bundled subframe HTTP CSPs in `desktop/electron/app-protocol.ts`:
  - `default-src 'self'`, `object-src 'none'`, `base-uri 'none'`, `form-action 'self'`
  - `script-src 'self' 'wasm-unsafe-eval'` (required for bundled WASM such as `libopenmpt`)
  - `style-src 'self' 'unsafe-inline'`
  - `media-src 'self' data: blob: mxc: tungstn-media-download: tungstn-media-playback:` (no wildcard `https:`)
  - `connect-src 'self' mxc:` (no wildcard `https:` or `wss:`; Matrix federation, LiveKit VoIP, and public/authenticated GIF search execute inside the Rust sidecar; `desktop/electron/window-navigation.ts` also blocks external `http:`/`https:`/`ws:`/`wss:` subresource egress from trusted app frames and workers)
  - `frame-src 'self'` plus click-to-load embeds restricted to `youtube-nocookie.com/embed/`, `player.vimeo.com/video/`, `open.spotify.com/embed/`, and `w.soundcloud.com/player/` (`desktop/electron/embed-policy.ts` enforces subframe sandboxing and header/cookie stripping; `desktop/electron/window-navigation.ts` blocks third-party telemetry hosts)
  - The bundled local subframe served under `tungstn-app://renderer/` receives explicit HTTP `Content-Security-Policy` and `Referrer-Policy: no-referrer` headers: `login-shader.html` (`default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'`).
- Packaged binaries enable Electron fuses (`desktop/scripts/after-pack.cjs`, verified in `desktop/scripts/verify-desktop-package.mjs`): `RunAsNode=false`, `GrantFileProtocolExtraPrivileges=false`, `EnableNodeOptionsEnvironmentVariable=false`, `EnableNodeCliInspectArguments=false`, `OnlyLoadAppFromAsar=true`, `EnableCookieEncryption=true`, and `EnableEmbeddedAsarIntegrityValidation=true` on macOS and Windows.

### Electron Main ↔ Rust Sidecar (`tungstn-node`)

- Electron communicates with `tungstn-node` over parent-child stdio pipes — there is no TCP listener or local socket exposed to unrelated processes for core RPC.
- On startup, Electron obtains/unwraps the local master key from the OS keyring via `safeStorage` (macOS Keychain, Windows DPAPI, Linux Secret Service or KWallet) and refuses insecure plaintext fallback (`desktop/electron/main.ts`). Before JSON-RPC begins, Electron sends an 88-byte binary bootstrap frame (`TGBOOT01` + 32-byte storage key + 16-byte presentation nonce + 32-byte encoded-video nonce) directly to `tungstn-node` stdin (`crates/tungstn-core/src/desktop_bootstrap.rs`).
- Stdio request lines are read by `RequestLines` (`crates/tungstn-node/src/request_lines.rs`), which caps single frames at `MAX_REQUEST_BYTES = 96 * 1024 * 1024` (96 MiB) and zeroizes scratch and grown buffers immediately after consumption so credentials do not linger in discarded allocations. `crates/tungstn-node/src/main.rs` also bounds aggregate in-flight request bytes to `MAX_INFLIGHT_REQUEST_BYTES = 160 * 1024 * 1024` (160 MiB) while keeping `CancelUpload` and `CancelDownload` unblocked.
- Electron scrubs ambient `TUNGSTN_*` environment variables (and `RUST_LOG` in production builds) before applying authoritative sidecar overrides (`desktop/electron/sidecar-service.ts`), and release builds of `tungstn-node` ignore ambient `RUST_LOG` while redacting raw causal errors from stderr and IPC responses (`crates/tungstn-node/src/commands/error_projection.rs`, `crates/tungstn-node/src/error.rs`).
- Sidecar child workers (video capture/encode, decode, global shortcuts) are spawned with `env_clear()` and an explicit minimal environment allowlist (`crates/tungstn-core/src/worker_environment.rs`).

## Backend, Network & Content Protections

- **HTTPS & SSRF protection:** `validate_homeserver_url()` (`crates/tungstn-core/src/auth/homeserver.rs`) delegates to `validate_public_url()` (`crates/tungstn-core/src/net/ssrf.rs`), enforcing HTTPS in production builds, rejecting embedded credentials, and blocking loopback, link-local, unspecified, and private IP ranges (including DNS validation). Vendored `reqwest` `0.13.5` (`patches/reqwest-0.13.5/`) adds an opt-in `request_body_policy` that fails closed unless `redirect::Policy::none()` is configured, validating SDK-generated URLs before dispatch and bounding decoded response streams. Streaming large media downloads and bounded inline range playback (`fetch_media_range`, `crates/tungstn-core/src/media_range.rs`, strictly clamped to a `2 MiB` chunk ceiling with immediate abort on oversized `200 OK` responses without buffering) use `media_stream_client_builder()` (`crates/tungstn-core/src/net/ssrf.rs`), which pins requests strictly to the account's validated homeserver origin, optional subpath prefix, and Matrix media download endpoints while disabling automatic HTTP decompression (`Accept-Encoding: identity`), idle connection pooling (`pool_max_idle_per_host(0)`), and redirects, with per-frame `read_timeout` enforcement.
- **HTML, media & URL sanitization:** Outbound Matrix `formatted_body` HTML is sanitized via `ammonia::Builder` with a strict allowlist of Matrix attributes (`img[data-mx-emoticon,height]`, `code[class]`, `span[data-mx-spoiler]`) and `mxc:` URL schemes (`crates/tungstn-core/src/room/messaging/`). Inbound HTML rendering is sanitized via `DOMPurify`. Outbound image uploads strip metadata via Exiv2 (`crates/tungstn-image-upload/`), and shared/pasted URLs strip known tracking parameters using the vendored AdGuard filter (`@adguard/tsurlfilter`).
- **Cache, storage & multi-account isolation:** Media cache paths (`crates/tungstn-core/src/media.rs`) hash full `mxc://` URIs with SHA-256 into flat hex filenames to prevent path traversal. Preference writes (`crates/tungstn-core/src/config.rs`) go through `crate::private_storage::atomic_write()` (`tempfile` + `sync_all()` + atomic persist + Unix parent-directory fsync). Multi-account room lookups (`crates/tungstn-node/src/commands/helpers.rs`) resolve strictly by `(client_id, room_id)` against generation-bound handles, and lagged event-bridge broadcasts (`crates/tungstn-node/src/event_bridge.rs`) emit `AppEvent::ResyncNeeded` so the UI resynchronizes.
- **Real-time voice & video (LiveKit / MatrixRTC):** `patches/livekit-0.13.0/` and `crates/tungstn-core/src/voip/` enforce fail-closed media-track and data-channel E2EE checks, sender key-index initialization and retired key-slot overwriting, local participant identity pinning across reconnects/updates/room moves, panic-free SFU protobuf parsing, AEAD-authenticated data participant identity binding (see `patches/livekit-0.13.0/TUNGSTN.md`), MatrixRTC verified-user and blacklist key-distribution enforcement (`key_transport.rs`, `room_session.rs`), and loopback-only encoded-video bridge enforcement (`remote_encoded_video.rs`).

## Data-at-Rest Encryption Boundary

Tungstn explicitly separates locally encrypted artifacts from owner-restricted profile metadata and caches:

- **Encrypted at rest (or RAM-only):**
  - Matrix SDK crypto/state/event-cache SQLite databases (`matrix-sdk-*.sqlite3`) and local FTS5 search database (`search-index.sqlite3`) via bundled SQLCipher with HKDF-SHA256 keys derived from the OS-keyring-wrapped master key (`crates/tungstn-core/src/storage_protection.rs`).
  - Persisted session credentials (`sessions.json`) and per-account GIF search API keys (`gif-search-credentials.enc`, decrypted on demand and purged on account retirement) via AES-256-GCM (`aws-lc-rs`) under domain-separated HKDF-SHA256 keys.
  - Unsent message drafts (`local-drafts-v1/`) via OS `safeStorage` (requiring allowlisted secure backends on Linux via `assessLinuxSecureStorage`).
  - Decrypted media thumbnails (held strictly in RAM; never written to disk).
- **Protected by OS owner-only permissions (`0700`/`0600` on Unix, owner-only DACLs on Windows):**
  - `preferences.json` (including `notifications.delivered_ledger` and account-scoped settings, which are purged for retired accounts on logout/retirement), `emoji-healing.json`, `media-downloads.json`, `resumable-downloads.json`, `emoji-cache/`, `soundboard-cache/`, custom `notification-sounds/` (orphaned files pruned on account retirement), `download-staging/`, and renderer `localStorage`.
  - **Single-pass E2EE media download staging & resumable partial trade-off:** Streaming media downloads (`crates/tungstn-core/src/media_download.rs`) write single-pass into the flat, owner-restricted `<userData>/download-staging/` directory (`tungstn-dl-*.part` for non-resumable downloads and `tungstn-res-<resume_key>.part` + `tungstn-res-<resume_key>.meta.json` for resumable downloads, `0700`/`0600` on Unix or protected owner-only DACL on Windows) so large (>64 MiB) attachments stay within 1× disk usage and ~512 KiB streaming RAM without post-download decrypt stalls. Because Matrix V2 attachment encryption verifies ciphertext SHA-256 only at EOF, transient unverified plaintext exists inside private `download-staging/` during active or paused resumable E2EE downloads; on resume, `V2StreamDecryptor` replays `plaintext[0..N]` through AES-256-CTR (`P XOR K == C`) to recover exact ciphertext bytes and advance the CTR stream to offset `N`, verifies the full ciphertext SHA-256 across `0..EOF` before promotion to `<uuid>.verified` (any tampering in `0..N` or `N..EOF` fails with `IntegrityMismatch` and unlinks `.part` + `.meta.json`), and **never persists `source_json`, encryption keys, IVs, or MXC URLs in `.meta.json`** (only `version`, `resume_key`, `client_id`, `source_hash = sha256(source_json)`, `encrypted`, `bytes_written`, `total_bytes`, `etag`, `last_modified`, `content_type`, and `updated_at_ms`). Resumable partials are retained only across recoverable errors or sidecar shutdown when an HTTP validator (`ETag`/`Last-Modified`) was present and are unlinked immediately on explicit cancel, `discard_partial`, logout/account retirement, permanent errors, `discard_resumable_media_download`, or `purge_account_download_partials`. On next sidecar startup, `sweep_orphaned_downloads` deletes non-resumable `.part`/`.verified` leftovers and sweeps orphaned, corrupt, mismatched-length, or expired resumable pairs beyond the **7-day sweep TTL** while retaining valid unexpired pairs (`part.len() == meta.bytes_written > 0`), skipping symlinks, and preserving `.private-permissions-v1`/`.private-permissions-v2`.

## Release Integrity & Out-of-Scope Threats

This IPC boundary does not protect against a compromised renderer using intentionally exposed user-level commands, a compromised Electron main process, or binary replacement on disk.

- Packaged sidecars must resolve under `process.resourcesPath`; production startup rejects paths outside it. Development builds intentionally allow unsigned sidecars from `target/debug`.
- Official distribution releases (`TUNGSTN_DISTRIBUTION_BUILD=1`) always verify Ed25519-signed update manifests (`latest-linux.yml.sig`, `latest.yml.sig`, `latest-mac.yml.sig`), exact asset sizes, and SHA-512 package digests across Linux, Windows, and macOS (`desktop/shared/desktop-release.cjs`), plus publish signed `SHA256SUMS` + `SHA256SUMS.sig`. Explicit fail-closed per-platform signing modes (`TUNGSTN_MAC_SIGNING_MODE=developer-id|adhoc` and `TUNGSTN_WINDOWS_SIGNING_MODE=authenticode|ed25519`, defaulting to strict OS signing) layer Apple Developer ID + notarization + Hardened Runtime + Squirrel.Mac on macOS and Authenticode + certificate pinning on Windows when configured. FOSS Ed25519 macOS releases (`TUNGSTN_MAC_SIGNING_MODE=adhoc`) intentionally omit Hardened Runtime and notarization and use Ed25519 manifest verification with an atomic `.app` bundle swapper (`desktop/electron/macos-app-install.ts`), while FOSS Ed25519 Windows releases (`TUNGSTN_WINDOWS_SIGNING_MODE=ed25519`) use per-user-only NSIS + PE identity/version verification in `tungstn-system-helper.exe` (an Authenticode-signed helper never downgrades to unsigned verification, and machine-wide Windows actions remain strictly Authenticode-only).

## Security-Sensitive Review Areas

When auditing or modifying the desktop shell or backend, pay special attention to:

- `desktop/electron/chromium-flags.ts`, `desktop/scripts/check-network-egress.mjs`, `clippy.toml`, & `crates/xtask/src/egress_audit.rs` — Chromium background-networking lockdown, Layer 1 static egress allowlists, offline HTML/CSS/widget checks, Rust outbound-crate centralization, and telemetry/crash-reporting denylists.
- `desktop/electron/renderer-csp.ts` & `desktop/electron/app-protocol.ts` — keeping `connect-src 'self' mxc:` and `media-src` free of wildcard `https:`/`wss:`, reviewing `style-src 'unsafe-inline'` for React styling, and preserving strict HTTP CSP on the bundled `login-shader.html` subframe.
- `desktop/electron/security.ts` & `desktop/electron/ipc-allowlist.ts` — sender frame validation, single-use protocol request grants, and invoke/event allowlists.
- `desktop/electron/embed-policy.ts` & `desktop/electron/window-navigation.ts` — subframe sandbox policies and external navigation allowlists.
- `crates/tungstn-node/src/request_lines.rs` — stdio request framing limit (`96 MiB`) and buffer zeroization.
- `patches/livekit-0.13.0/` & `crates/tungstn-core/src/voip/` — fail-closed E2EE enforcement, identity pinning, and key-distribution checks.
- Release signing modes, notarization, Electron fuses, macOS ad-hoc bundle swapper, Windows helper verification policy, and Ed25519 manifest verification (`desktop/scripts/verify-desktop-package.mjs`, `desktop/shared/desktop-release.cjs`, `desktop/electron/macos-app-install.ts`, `crates/tungstn-system-helper/src/windows_update_policy.rs`).

## Key Security Dependencies

| Component | Purpose |
| --- | --- |
| `ammonia` (`4`) | Outbound Matrix HTML sanitization |
| `dompurify` (`^3.5.0`) | Inbound renderer HTML sanitization |
| `sha2` (`0.10`) | SHA-256 hashing for media cache filenames and integrity checks |
| `rusqlite` (`bundled-sqlcipher`) | Encrypted local Matrix SDK and FTS5 SQLite databases (CommonCrypto on macOS, system OpenSSL on Linux, `aws-lc-rs` via `patches/libsqlite3-sys-0.40.0/` on Windows) |
| `rustls` / `aws-lc-rs` | TLS transport and AES-256-GCM session file encryption |
| `zeroize` (`1`) | Wiping sensitive request frames and key material in memory |
| `exiv2` (`0.28.9`) | Stripping outbound image metadata prior to upload |
| `@adguard/tsurlfilter` (`6.1.0`) | Stripping tracking parameters from shared/pasted URLs |

## Verification

Workspace security, lint, and regression tests are enforced via:

- `cargo xtask check-rust` (Layer 1B Rust egress centralization & `Cargo.lock` telemetry audit via `crates/xtask/src/egress_audit.rs`, formatting, Clippy with warnings denied and `clippy.toml` `disallowed-methods` outbound network guards, workspace unit/integration tests, rustdoc with `-Dwarnings`, and generated binding freshness)
- `pnpm --dir desktop check` (formatting, Layer 1A static network-egress / offline-asset / telemetry-package audit via `pnpm egress:check` (`desktop/scripts/check-network-egress.mjs`), strict frontend lint, TypeScript checks, notice/font/tracking-rule verification, and Vitest including `chromium-flags.test.ts`, `security.test.ts`, `ipc-allowlist.test.ts`, `preload-sandbox.test.ts`, `bundled-licenses.test.ts`, and `check-network-egress.test.mjs`)
