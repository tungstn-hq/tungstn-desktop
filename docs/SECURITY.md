# Security Architecture & Hardening Log

> **Reporting a vulnerability?** See the root [SECURITY.md](../SECURITY.md) for private disclosure instructions.

This document describes Tungstn Desktop's trust boundary, active hardening controls, and the historical security audit log carried forward into the current Electron + Rust sidecar architecture.

> **Historical note:** The original manual audit (findings H-1 through L-4 below) was performed against a retired Tauri desktop shell. Tungstn has since migrated to **Electron 45** + an external Rust sidecar workspace (`tungstn-node` over stdio JSON-RPC, supervising isolated media and shortcut workers). Domain-level fixes in `tungstn-core` carried over and have since been expanded; file paths and Electron controls below reflect the current codebase.

## Scope

- **Backend:** Rust workspace crates under `crates/` (especially `crates/tungstn-core/`, `crates/tungstn-node/`, and isolated media/helper workers) plus local patches in `patches/`
- **Frontend & Shell:** Electron main/preload process in `desktop/electron/` and React renderer in `desktop/src/`
- **Packaging & Release:** `desktop/package.json` (`electron-builder`), `desktop/scripts/after-pack.cjs`, `desktop/scripts/verify-desktop-package.mjs`, and workspace `Cargo.toml`

## Trust Boundary & Startup Controls

### Electron Renderer ↔ Main Process

- The main `BrowserWindow` (`desktop/electron/window.ts`) runs with `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, and `webSecurity: true`.
- Packaged builds load the renderer from a custom privileged scheme (`tungstn-app://renderer/index.html`, defined in `desktop/electron/security.ts` and `desktop/electron/app-protocol.ts`) rather than `file://`. Development builds constrain trust strictly to `http://localhost:5173`.
- Privileged IPC handlers validate the live main window, main frame, and exact trusted document URL via `createAppSenderValidator` (`desktop/electron/security.ts`).
- `desktop/electron/preload.ts` exposes a narrow `window.electronAPI` surface with no raw `ipcRenderer` access. Invoke and push channels are checked against `desktop/electron/ipc-allowlist.ts`, and core sidecar command IDs are checked against the generated `desktop/electron/core-command-ids.ts` allowlist (`283` public commands; `20` internal/private commands are blocked from direct renderer invocation).
- Renderer Content Security Policy is defined in `desktop/electron/renderer-csp.ts` and enforced alongside bundled subframe HTTP CSPs in `desktop/electron/app-protocol.ts`:
  - `default-src 'self'`, `object-src 'none'`, `base-uri 'none'`, `form-action 'self'`
  - `script-src 'self' 'wasm-unsafe-eval'` (required for bundled WASM such as `libopenmpt`)
  - `style-src 'self' 'unsafe-inline'`
  - `media-src 'self' data: blob: mxc: tungstn-media-download: tungstn-media-playback:` (no wildcard `https:`)
  - `connect-src 'self' mxc:` (no wildcard `https:` or `wss:`; Matrix federation, LiveKit VoIP, and public/authenticated GIF search execute inside the Rust sidecar; `desktop/electron/window-navigation.ts` also blocks external `http:`/`https:`/`ws:`/`wss:` subresource egress from trusted app frames and workers)
  - `frame-src 'self'` plus click-to-load embeds restricted to `youtube-nocookie.com/embed/`, `player.vimeo.com/video/`, `open.spotify.com/embed/`, and `w.soundcloud.com/player/` (`desktop/electron/embed-policy.ts` enforces subframe sandboxing and header/cookie stripping; `desktop/electron/window-navigation.ts` blocks third-party telemetry hosts)
  - Bundled local subframes served under `tungstn-app://renderer/` receive explicit HTTP `Content-Security-Policy` and `Referrer-Policy: no-referrer` headers: `login-shader.html` (`default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'`), `usercontent/index.html` (`default-src 'none'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'`), and `storage-migration.html` (`default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`).
- Packaged binaries enable Electron fuses (`desktop/scripts/after-pack.cjs`, verified in `desktop/scripts/verify-desktop-package.mjs`): `RunAsNode=false`, `GrantFileProtocolExtraPrivileges=false`, `EnableNodeOptionsEnvironmentVariable=false`, `EnableNodeCliInspectArguments=false`, `OnlyLoadAppFromAsar=true`, `EnableCookieEncryption=true`, and `EnableEmbeddedAsarIntegrityValidation=true` on macOS and Windows.

### Electron Main ↔ Rust Sidecar (`tungstn-node`)

- Electron communicates with `tungstn-node` over parent-child stdio pipes — there is no TCP listener or local socket exposed to unrelated processes for core RPC.
- On startup, Electron obtains/unwraps the local master key from the OS keyring via `safeStorage` (macOS Keychain, Windows DPAPI, Linux Secret Service or KWallet) and refuses insecure plaintext fallback (`desktop/electron/main.ts`). Before JSON-RPC begins, Electron sends an 88-byte binary bootstrap frame (`TGBOOT01` + 32-byte storage key + 16-byte presentation nonce + 32-byte encoded-video nonce) directly to `tungstn-node` stdin (`crates/tungstn-core/src/desktop_bootstrap.rs`).
- Stdio request lines are read by `RequestLines` (`crates/tungstn-node/src/request_lines.rs`), which caps single frames at `MAX_REQUEST_BYTES = 96 * 1024 * 1024` (96 MiB) and zeroizes scratch and grown buffers immediately after consumption so credentials do not linger in discarded allocations. `crates/tungstn-node/src/main.rs` also bounds aggregate in-flight request bytes to `MAX_INFLIGHT_REQUEST_BYTES = 160 * 1024 * 1024` (160 MiB) while keeping `CancelUpload` unblocked.
- Electron scrubs ambient `TUNGSTN_*` environment variables (and `RUST_LOG` in production builds) before applying authoritative sidecar overrides (`desktop/electron/sidecar-service.ts`), and release builds of `tungstn-node` ignore ambient `RUST_LOG` while redacting raw causal errors from stderr (`crates/tungstn-node/src/commands/error_projection.rs`).
- `tungstn-core` encrypts per-account SQLite databases (`matrix-sdk-*.sqlite3` and FTS5 search DB) with bundled SQLCipher using HKDF-SHA256-derived keys, and encrypts `sessions.json` with AES-256-GCM via `aws-lc-rs` (`crates/tungstn-core/src/storage_protection.rs`).
- Sidecar child workers (video capture/encode, decode, global shortcuts) are spawned with `env_clear()` and an explicit minimal environment allowlist (`crates/tungstn-core/src/worker_environment.rs`).

### Data-at-Rest Encryption Boundary

Tungstn explicitly separates locally encrypted artifacts from owner-restricted profile metadata and caches:

- **Encrypted at rest (or RAM-only):**
  - Matrix SDK crypto/state/event-cache SQLite databases (`matrix-sdk-*.sqlite3`) and local FTS5 search database (`search-index.sqlite3`) via bundled SQLCipher with HKDF-SHA256 keys derived from the OS-keyring-wrapped master key.
  - Persisted session credentials (`sessions.json`) via AES-256-GCM (`aws-lc-rs`).
  - Unsent message drafts (`local-drafts-v1/`) via OS `safeStorage` (requiring allowlisted secure backends on Linux via `assessLinuxSecureStorage`).
  - Decrypted media thumbnails (held strictly in RAM; never written to disk).
- **Protected by OS owner-only permissions (`0700`/`0600` on Unix, owner-only DACLs on Windows; tracked for post-launch encryption):**
  - `preferences.json` (including `notifications.delivered_ledger` and account-scoped settings, which are purged for retired accounts on logout/retirement), `emoji-healing.json`, `media-downloads.json`, `emoji-cache/`, `soundboard-cache/`, custom `notification-sounds/` (orphaned files pruned on account retirement), and renderer `localStorage`.

### Out-of-Scope Threats & Integrity

This IPC boundary does not protect against a compromised renderer using intentionally exposed user-level commands, a compromised Electron main process, or binary replacement on disk.

- Packaged sidecars must resolve under `process.resourcesPath`; production startup rejects paths outside it. Development builds intentionally allow unsigned sidecars from `target/debug`.
- Official distribution releases (`TUNGSTN_DISTRIBUTION_BUILD=1`) always verify Ed25519-signed update manifests (`latest-linux.yml.sig`, `latest.yml.sig`, `latest-mac.yml.sig`), exact asset sizes, and SHA-512 package digests across Linux, Windows, and macOS (`desktop/shared/desktop-release.cjs`), plus publish signed `SHA256SUMS` + `SHA256SUMS.sig`. Explicit fail-closed per-platform signing modes (`TUNGSTN_MAC_SIGNING_MODE=developer-id|adhoc` and `TUNGSTN_WINDOWS_SIGNING_MODE=authenticode|ed25519`, defaulting to strict OS signing) layer Apple Developer ID + notarization + Hardened Runtime + Squirrel.Mac on macOS and Authenticode + certificate pinning on Windows when configured. FOSS Ed25519 macOS releases (`TUNGSTN_MAC_SIGNING_MODE=adhoc`) intentionally omit Hardened Runtime and notarization and use Ed25519 manifest verification with an atomic `.app` bundle swapper (`desktop/electron/macos-app-install.ts`), while FOSS Ed25519 Windows releases (`TUNGSTN_WINDOWS_SIGNING_MODE=ed25519`) use per-user-only NSIS + PE identity/version verification in `tungstn-system-helper.exe` (an Authenticode-signed helper never downgrades to unsigned verification, and machine-wide Windows actions remain strictly Authenticode-only).

## Historical Audit Findings & Current Status

### HIGH Severity

#### H-1 — Overly Permissive CSP (Retired — Tauri-era)

| | |
| --- | --- |
| **Original file** | *(removed with Tauri shell)* |
| **Original risk** | Tauri webview CSP was overly permissive. |
| **Current status** | Retired with the Tauri shell. Electron enforces `rendererCsp` in `desktop/electron/renderer-csp.ts` on `tungstn-app://renderer/index.html` (`connect-src 'self' mxc:`, `media-src` without `https:`) with `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`, and `webSecurity: true`. Matrix, LiveKit, and GIF search traffic execute in the Rust sidecar; `style-src 'self' 'unsafe-inline'` remains active for React/Tailwind inline styles and should stay scoped during future reviews. |

#### H-2 — Server-Side Request Forgery (SSRF) via Homeserver URL (Fixed)

| | |
| --- | --- |
| **Current files** | `crates/tungstn-core/src/auth/homeserver.rs`, `crates/tungstn-core/src/net/ssrf.rs`, `patches/reqwest-0.13.5/` |
| **Risk** | Supplying `http://169.254.169.254/...` or loopback/private addresses as a homeserver URL could cause the backend to probe internal infrastructure. |
| **Fix** | `validate_homeserver_url()` delegates to `crate::net::ssrf::validate_public_url()`, enforcing HTTPS, rejecting embedded credentials, and blocking loopback, link-local, unspecified, and private IP ranges (with DNS validation). Patched `reqwest` `0.13.5` adds an opt-in `request_body_policy` (failing closed unless `redirect::Policy::none()` is configured) to check SDK-generated URLs before dispatch and bound decoded streaming bodies. |

---

### MEDIUM Severity

#### M-1 — Raw Error Messages Leaked to Frontend (Fixed)

| | |
| --- | --- |
| **Current files** | `crates/tungstn-node/src/commands/error_projection.rs`, `crates/tungstn-node/src/error.rs` |
| **Risk** | Forwarding raw `.to_string()` errors across IPC could leak internal paths, SQL errors, or SDK details. |
| **Fix** | `sanitize_err(context)` (`ErrorProjection::redacted`) logs causal diagnostics via `tracing` while returning generic public error strings to the renderer. Only explicitly mapped user-facing errors are projected through `project_core_error`. |

#### M-2 — Path Traversal in Media Cache (Fixed)

| | |
| --- | --- |
| **Current file** | `crates/tungstn-core/src/media.rs` |
| **Risk** | Naive string replacement on `mxc://` URIs could allow cache directory traversal. |
| **Fix** | `path_for()` hashes the full `mxc_uri` with SHA-256, producing a flat hexadecimal filename confined to the cache directory. |

#### M-3 — Non-Atomic Preference Writes (Fixed)

| | |
| --- | --- |
| **Current files** | `crates/tungstn-core/src/config.rs`, `crates/tungstn-core/src/private_storage.rs` |
| **Risk** | Direct `std::fs::write()` could corrupt local preference files on mid-write crash. |
| **Fix** | `config.rs` writes through `crate::private_storage::atomic_write()`, which creates a `tempfile::NamedTempFile` in the target directory, calls `sync_all()`, atomically persists it into place, and fsyncs the parent directory on Unix. |

#### M-4 — No HTTPS Enforcement (Fixed)

| | |
| --- | --- |
| **Current files** | `crates/tungstn-core/src/auth/homeserver.rs`, `crates/tungstn-core/src/net/ssrf.rs` |
| **Risk** | Plaintext `http://` homeserver URLs could expose credentials in transit. |
| **Fix** | `validate_homeserver_url()` rejects non-`https` schemes in production builds (combined with H-2; loopback fixtures are enabled only under `cfg(test)` or the `loopback-test-fixtures` feature). |

#### M-5 — Unsanitized HTML in Outbound Messages (Fixed)

| | |
| --- | --- |
| **Current files** | `crates/tungstn-core/src/room/messaging/text.rs`, `crates/tungstn-core/src/room/messaging/attachments.rs`, `crates/tungstn-core/src/client/profile.rs` |
| **Risk** | Passing user-supplied HTML directly into Matrix `formatted_body` could inject dangerous tags or attributes into other clients. |
| **Fix** | `sanitize_formatted_body()` runs `ammonia::Builder` with a narrow allowlist of Matrix-specific attributes (`img[data-mx-emoticon,height]`, `code[class]`, `span[data-mx-spoiler]`) and `mxc:` URL schemes before emitting outbound events. Inbound rendering also sanitizes via `DOMPurify`. |

---

### LOW Severity

#### L-1 — Room Handle Lookup Matched Only `client_id` (Fixed)

| | |
| --- | --- |
| **Current file** | `crates/tungstn-node/src/commands/helpers.rs` |
| **Risk** | Matching only `client_id` in multi-account sessions could resolve or mutate the wrong room. |
| **Fix** | Centralized lookup helpers (`visible_non_space_room`, `known_room`) resolve rooms strictly by both `client_id` and `room_id` against generation-bound handles. |

#### L-2 — Unused Shell Plugin (Retired — Tauri-era)

| | |
| --- | --- |
| **Status** | `tauri-plugin-shell` was removed with the Tauri shell. Electron main does not expose arbitrary shell execution to the renderer; `open-external` checks an explicit URL protocol allowlist (`http:`, `https:`, `mailto:`, `tel:`, `matrix:`) in `desktop/electron/security.ts`. |

#### L-3 — Tauri `'unsafe-inline'` in `style-src` (Retired — Tauri-era)

| | |
| --- | --- |
| **Status** | Combined with H-1; no Tauri CSP remains. |

#### L-4 — Silent Event Loss on Broadcast Lag (Fixed)

| | |
| --- | --- |
| **Current file** | `crates/tungstn-node/src/event_bridge.rs` |
| **Risk** | Dropping lagged `tokio::broadcast` events silently could leave the UI stale without triggering recovery. |
| **Fix** | On `RecvError::Lagged`, `event_bridge.rs` emits `AppEvent::ResyncNeeded { missed_events }` so the frontend refreshes state. |

## Ongoing Electron-Era Review Areas

When auditing or modifying the desktop shell, check:

- `desktop/electron/renderer-csp.ts` & `desktop/electron/app-protocol.ts` — keeping `connect-src 'self' mxc:` and `media-src` free of wildcard `https:`/`wss:`, reviewing `style-src 'unsafe-inline'` for React styling, and preserving strict HTTP CSPs on bundled subframes (`login-shader.html`, `usercontent/index.html`, `storage-migration.html`).
- `desktop/electron/security.ts` & `desktop/electron/ipc-allowlist.ts` — sender frame validation, single-use protocol request grants, and invoke/event allowlists.
- `desktop/electron/embed-policy.ts` & `desktop/electron/window-navigation.ts` — subframe sandbox policies and external navigation allowlists.
- `crates/tungstn-node/src/request_lines.rs` — stdio request framing limit (`96 MiB`) and buffer zeroization.
- `patches/livekit-0.13.0/` & `crates/tungstn-core/src/voip/` — fail-closed media-track and data-channel E2EE checks, sender key-index initialization and retired key-slot overwriting, local participant identity pinning across reconnects/updates/room moves, panic-free SFU protobuf parsing, AEAD-authenticated data participant identity binding (see `patches/livekit-0.13.0/TUNGSTN.md`), MatrixRTC verified-user and blacklist key-distribution enforcement (`key_transport.rs`, `room_session.rs`), and loopback-only encoded-video bridge enforcement (`remote_encoded_video.rs`).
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

- `cargo xtask check-rust` (formatting, Clippy with warnings denied, workspace unit/integration tests, rustdoc with `-Dwarnings`, and generated binding freshness)
- `pnpm --dir desktop check` (formatting, strict frontend lint, TypeScript checks, notice/font/tracking-rule verification, and Vitest including `security.test.ts`, `ipc-allowlist.test.ts`, `preload-sandbox.test.ts`, and `bundled-licenses.test.ts`)
