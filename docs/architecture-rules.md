# Architecture Rules & Design Philosophy

This document defines Tungstn Desktop's engineering principles, process boundaries, module ownership, and Rust/TypeScript quality rules. Use it as the day-to-day reference when placing new code, designing boundaries, or reviewing pull requests.

## Design Philosophy

- **Isolate untrusted and platform-sensitive work across process boundaries.** The renderer runs sandboxed with strict CSP and IPC allowlists; Matrix networking, E2EE, and storage live in a local Rust backend (`tungstn-node` + `tungstn-core`); video capture, encoding, decoding, and OS global shortcuts run in dedicated native sidecars.
- **Prefer concrete types and plain functions over speculative abstractions.** Express ownership, lifetimes, and state transitions directly in the type system. Introduce a trait only when a real volatile boundary requires substitution, and a factory only when construction enforces genuine product policy. Do not add DI containers, service locators, or wrapper traits that merely mirror `matrix-sdk`.
- **Let upstream protocol crates own protocol mechanics.** `matrix-sdk`, `matrix-sdk-ui`, and `ruma` own Matrix requests, event semantics, aggregation, encryption sync, and retries. Tungstn wraps them at thin boundaries for product policy, generation-safe lifecycles, and stable SDK-free DTOs.
- **Organize by domain cohesion, not arbitrary line caps.** Split modules when they mix independently changing responsibilities or obscure ownership; keep cohesive code together when splitting only adds indirection.
- **Fail closed by default.** Compiler, Clippy, and rustdoc warnings are denied workspace-wide; `unsafe` code is denied outside documented FFI/OS adapters; release signing modes never silently downgrade.

## Process & Layer Boundaries

```text
desktop/ (Electron + React renderer & main process)
  │  stdio JSON-RPC (TGBOOT01 bootstrap + line-delimited requests/events)
  ▼
crates/tungstn-node/ (IPC transport, command catalog, dispatch, error projection)
  │  SDK-free handles & DTOs (crates/tungstn-ipc-types/)
  ▼
crates/tungstn-core/ (Matrix SDK, SQLCipher storage, FTS5 search, VoIP, soundboard, preferences)
  │
  ├── tungstn-system-helper        (X11/macOS/Windows global shortcuts; Windows install broker)
  ├── tungstn-video-worker         (isolated screen capture & hardware encoding)
  ├── tungstn-video-decode-worker  (isolated remote video decoding via FFmpeg / D3D)
  ├── tungstn-media-presenter-node (Node-API addon for shared-surface frame presentation)
  └── tungstn-image-upload / exiv2 (image preparation & metadata stripping)
```

### Desktop (`desktop/`)

- `desktop/electron/` owns the Electron main process: window lifecycle, tray, CSP and custom protocols, OS keyring (`safeStorage`), updater integration, and sidecar process supervision.
- `desktop/shared/` owns small cross-process contracts shared between Electron main, scripts, and build tooling (such as release validation and the app command manifest).
- `desktop/src/app/` owns the renderer shell, top-level navigation composition, and global providers.
- `desktop/src/core/` owns the typed IPC bridge, shared domain types, and cross-feature event wiring.
- `desktop/src/features/<feature>/` owns feature UI, feature stores, adapters, and colocated helpers.
- `desktop/src/shared/` owns generic UI primitives and domain-free helpers.

**Rules:**

- Code that exists primarily for one feature belongs inside `desktop/src/features/<feature>/`.
- Components consume store actions and props rather than embedding domain business rules.
- Pages compose sections and navigation state rather than implementing feature internals.
- Zustand stores act as orchestration layers; pure state transforms and formatting belong in focused helpers or reducers.
- Event wiring composes small domain handlers rather than growing a monolithic switchboard.

### IPC Bridge (`crates/tungstn-node/` & `crates/tungstn-ipc-types/`)

- `crates/tungstn-ipc-types/` owns frontend-facing wire DTOs and neutral `JsonSchema` derives. It must stay independent of `tungstn-core` and `matrix-sdk`.
- `crates/tungstn-node/src/dispatcher.rs` validates command names against `command_catalog.rs` (`CORE_COMMAND_IDS` and `PRIVATE_COMMAND_IDS`) and delegates to domain `routing::owns` / `routing::dispatch` modules.
- `crates/tungstn-node/src/commands/` owns argument decoding, handle lookup (`commands/helpers.rs`), delegation to `tungstn-core`, and sanitized error projection (`commands/error_projection.rs`).
- `crates/tungstn-node/src/event_bridge.rs` is the sole serializer of `AppEvent` frames to stdout.

**Rules:**

- Keep business logic out of `tungstn-node`; node commands are thin dispatch adapters that return sanitized public errors and log causal diagnostics via `tracing`.
- Extract repeated command-resolution patterns before duplicating them a third time.
- Never hand-edit generated IPC files (`desktop/src/generated/bindings.ts`, `desktop/electron/core-command-ids.ts`); regenerate them from the schema-driven `export_bindings` test (`cargo test -p tungstn-node export_bindings`).

### Rust Core (`crates/tungstn-core/`)

`tungstn-core` is usable independently of `tungstn-node` and owns all Matrix SDK interaction, local persistence, VoIP/MatrixRTC orchestration, and conversion into `tungstn-ipc-types` wire DTOs.

#### Matrix SDK Ownership

- `SdkAuthenticationClientFactory` is the sole production Matrix client builder. Add builder policy only for an explicit Tungstn product or security requirement.
- Each authenticated runtime generation owns one `SyncService`. Tungstn sync observers may project product state but must never start a second room-list or encryption sync.
- Raw SDK clients and SDK event types stay inside `tungstn-core`. Outward APIs expose SDK-free, generation-bound handles and wire DTOs.

#### Handles, Capabilities & Lifecycle

- Resolve an authenticated client once into a concrete, cloneable, generation-bound handle that retains its exact runtime/session generation rather than storing an ID and re-querying a global manager. Never retain `ClientManager` inside a capability handle.
- Document whether a retained handle is a generation snapshot or a revocable lease (`AuthenticatedClient`, profile, and homeserver-capability handles are generation snapshots: same-ID replacement never retargets them, and registry removal does not revoke in-flight work).
- Keep `RoomHandle` as the room entry handle and request focused domain capabilities (`Timeline`, `RoomSettings`, `RoomMembers`, `RoomEmoticons`) explicitly rather than accumulating unrelated methods on one handle type.
- Separate pending candidates from installed generation authority inside a single generation registry: reservation guards cancel abandoned candidates, active sinks remain valid while replacements prepare, installation drains the old authority before activating the replacement, initial index batches precede live stream polling, and retired sessions never emit public diffs or enqueue search mutations.
- Give every installed timeline session ownership of its live-worker join handle and spawning runtime. Explicit close, replacement, unsubscribe, and shutdown transfer workers into cancellation-safe abort-and-join coordination; node-side leases use generation watermarks and broad-close barriers so stale closes cannot tear down a newer reopen.
- Never leave a terminal async drain's only join handle inside a cancelable caller: move it into lifecycle-owned coordination, cache the outcome for concurrent/retried callers, quiesce producers before draining, and reap completed tasks continuously from long-lived task sets.

#### Timeline & Storage Discipline

- At the SDK timeline boundary, adapt concrete SDK items once into named SDK-free internal values: formatting lives in the adapter, pure projection below it, and subscription lifecycle above it.
- Let one concrete SDK mirror own the `subscribe()` vector and apply each complete SDK diff batch before conversion, and one SDK-free projection owner maintain local-echo reconciliation so diff calculation and state replacement are atomic. Never resnapshot from `timeline.items()` or merge `/messages` as a second live authority.
- Do not treat `Timeline::items()` immediately after focused pagination as a coherent post-pagination snapshot; the SDK applies broadcasts asynchronously in a separate projection task. Code promising post-pagination counts or boundary IDs must wait on an explicit operation acknowledgment rather than sleeps, yields, or polling loops.
- For concrete SQLite/SQLCipher stores, prefer one cloneable repository owning its database path and write coordination (`adapter -> repository -> persistence/db`). All preference and metadata file writes must use atomic persistence (`private_storage::atomic_write`).

### Isolated Sidecars & Platform Adapters

- Platform-specific OS, audio, video, and global-shortcut code lives in dedicated crates (`tungstn-audio-{linux,macos,windows}`, `tungstn-video-{linux,macos,windows}`, `tungstn-global-shortcuts-{macos,windows}`, `tungstn-system-helper`, `tungstn-video-worker`, `tungstn-video-decode-worker`, `tungstn-media-presenter-node`, `tungstn-image-upload`).
- Cross-process media protocols live in small, dependency-light protocol crates (`tungstn-media`, `tungstn-media-worker-protocol`, `tungstn-media-presentation-protocol`) with explicit protocol version constants.
- Child workers are spawned with `env_clear()` and a minimal environment allowlist (`worker_environment.rs`).

## Rust Toolchain, Lints & Safety Policy

All 22 workspace members inherit `[workspace.lints]` from the root [Cargo.toml](../Cargo.toml), enforced by `cargo xtask check-rust` and CI:

- **Toolchain:** Rust `1.101.0` (pinned in [rust-toolchain.toml](../rust-toolchain.toml)), edition `2024`, Cargo resolver `3`, `unreachable_pub = "warn"`, and `warnings = "deny"` in [.cargo/config.toml](../.cargo/config.toml).
- **Clippy & static audits:** Default correctness, style, complexity, and performance lints are active, plus workspace denies/warns for unreachable `pub` items (`unreachable_pub`), unexplained suppressions (`allow_attributes_without_reason`), `dbg!`, `todo!`, `unimplemented!`, undocumented `unsafe`, needless collections, redundant clones, unused `async`, oversized futures/stack frames, and bare `unwrap`. Optional deeper audits (`cargo xtask audit-rust`, `cargo check-unused-deps`, `cargo check-feature-powerset`, `cargo coverage-summary`) wrap `cargo-shear`, `cargo-hack`, and `cargo-llvm-cov`.
- **Cognitive complexity:** Threshold `50` in [clippy.toml](../clippy.toml). Treat a warning as a prompt to review control flow and responsibility rather than splitting cohesive logic mechanically.
- **Unsafe Rust:** Denied workspace-wide (`unsafe_code = "deny"`, `unsafe_op_in_unsafe_fn = "deny"`). Narrow, item- or module-scoped `#[allow(unsafe_code, reason = "...")]` exceptions are permitted only at OS, FFI, GPU-surface, Node-API, and platform storage boundaries (currently `tungstn-audio-macos`, `tungstn-audio-windows`, `tungstn-core`, `tungstn-global-shortcuts-macos`, `tungstn-global-shortcuts-windows`, `tungstn-media-presentation-protocol`, `tungstn-media-presenter-node`, `tungstn-nvenc`, `tungstn-system-helper`, `tungstn-video-decode-worker`, `tungstn-video-linux`, `tungstn-video-macos`, and `tungstn-video-windows`). Every `unsafe` block must carry a `// SAFETY:` comment documenting the invariant that makes it sound.
- **Lint exceptions:** Prefer `#[expect(lint, reason = "...")]` for deterministic exceptions so stale suppressions fail automatically; reserve `#[allow(lint, reason = "...")]` for `cfg`-conditional code or external interfaces. Blanket Clippy group suppressions (`clippy::pedantic`, `clippy::nursery`, `clippy::restriction`) are not enabled; cherry-pick individual lints only when proven to improve correctness or clarity.

## Source Layout, Generated Files & Testing

- Prefer `domain.rs` + `domain/child.rs` over `domain/mod.rs`. Keep domain adapters and larger test modules beside the owning domain rather than creating generic `handles/`, `traits/`, or `managers/` buckets.
- Keep small implementation-local unit tests inside the owning source file when that improves navigation; split broader lifecycle, protocol, concurrency, or fixture suites into colocated `tests.rs` / `tests/` child modules or descriptive crate-level integration tests under `crates/*/tests/`.
- Frontend static checks (`pnpm --dir desktop check`) enforce import boundaries, hook rules, and platform isolation (`lint:frontend`), type-aware unreachable/redundant checks (`lint:oxlint` via `oxlint --type-aware`), dead-file/dependency/duplicate-export checks (`deadcode:check` via `knip`), and strict TypeScript unreachable-code checks (`allowUnreachableCode: false`, `allowUnusedLabels: false`), while printing files over 800 lines as advisory cohesion notes rather than merge blockers. On-demand deeper audits are available via `pnpm --dir desktop deadcode:audit` and `pnpm --dir desktop lint:oxlint:branches`.
- Never hand-edit generated files — regenerate them via their owning commands documented in [CONTRIBUTING.md](../CONTRIBUTING.md#regenerating-generated-files):
  - `desktop/src/generated/bindings.ts` & `desktop/electron/core-command-ids.ts`
  - `desktop/src/generated/i18next.d.ts` & `desktop/src/generated/resources.d.ts`
  - `LICENSES/openmpt/LICENSE.txt`, `LICENSES/third-party-npm.json`, & `LICENSES/third-party-cargo.json`
- Before refactoring an existing boundary or orchestration path: freeze observable responses, events, persistence, and lifecycle behavior with regression tests, keep `cargo xtask check` green, and make behavior-preserving structural changes separately from logic changes.

## Pull Request Review Checklist

- Does the code live in the layer that owns its responsibility (`desktop` UI vs `tungstn-node` transport vs `tungstn-core` domain vs sidecar worker)?
- Are Zustand stores and React components free of duplicated core business rules or direct SDK assumptions?
- Do `tungstn-node` commands remain thin dispatchers returning only sanitized errors?
- Are retained core handles explicitly generation-bound and free of `ClientManager` or raw SDK leaks?
- Does every lint suppression use a narrow, reasoned `#[expect]` (or `#[allow]` when `cfg`-conditional), and does every `unsafe` block document its soundness invariant?
- Were generated bindings, notices, or localization types regenerated rather than hand-edited?
- Do behavior, protocol, lifecycle, or persistence changes include regression tests?
