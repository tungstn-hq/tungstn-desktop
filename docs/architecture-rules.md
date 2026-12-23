# Architecture Rules

This document captures the repo guardrails that should stay true while features keep shipping.
It is meant to be the everyday reference for code placement, file growth, and review decisions.

## Intent

- Keep feature work understandable to a new maintainer within a few hours.
- Prevent large mixed-responsibility files from quietly growing back.
- Preserve the current boundary of `desktop -> node -> core`.
- Make refactors safer by isolating pure helpers and limiting command glue.

## Matrix SDK Ownership

- Matrix SDK, Matrix SDK UI, and Ruma own Matrix requests, event semantics, aggregation,
  encryption sync, and protocol retry.
- Tungstn may wrap native primitives for documented product policy, stable IPC projection, and
  generation-safe lifecycle, but must not reproduce SDK mechanics.
- One SDK UI sync service belongs to each authenticated runtime generation. Tungstn-owned sync
  observers may project product state but may not start a second room-list or encryption sync.
- `SdkAuthenticationClientFactory` is the sole production Matrix client builder. Add builder
  policy only for an explicit Tungstn requirement.
- Node and desktop consume SDK-free handles and DTOs. Raw SDK clients and SDK behavior remain in
  core; node owns transport decoding, dispatch, error projection, and serialization only.

## Layer Boundaries

### Desktop (Electron + React)

- `desktop/electron/` owns the Electron main-process code (window, tray, spawn of the
  Rust sidecar, OS integrations).
- `desktop/src/app/` owns the renderer app shell, route composition, and global providers.
- `desktop/src/core/` owns bridge code, shared domain types, and cross-feature event plumbing.
- `desktop/src/features/<feature>/` owns feature UI, state, adapters, and feature-local helpers.
- `desktop/src/shared/` owns reusable primitives and generic helpers with no feature semantics.

Rules:

- If a file exists primarily for one feature, it belongs in that feature.
- Components should consume store actions and props, not own business rules.
- Pages should compose sections and route state, not implement feature internals.
- Zustand stores should stay as orchestration layers; pure transforms belong in helpers or reducers.
- Event wiring should compose small domain handlers instead of growing one switchboard file.

### Node (IPC bridge)

- `crates/tungstn-node/src/commands/` owns argument unpacking, handle resolution, and error mapping.
- Node commands should call into `tungstn-core` and return sanitized errors only.
- Shared handle lookup belongs in `commands/helpers.rs`; causal diagnostic logging and sanitized
  public projection belong in `commands/error_projection.rs`.
- `crates/tungstn-node/src/dispatcher.rs` validates command names against
  `crates/tungstn-node/src/command_catalog.rs` (`CORE_COMMAND_IDS` and `PRIVATE_COMMAND_IDS`)
  and delegates to domain `routing::owns` / `routing::dispatch` modules.
- `crates/tungstn-node/src/event_bridge.rs` is the only place that serializes `AppEvent` to stdout.

Rules:

- No business logic in node commands.
- No direct frontend-only policy decisions in the command layer.
- Repeated command resolution patterns should be extracted before the third copy.
- The schema-driven `export_bindings` test in `main.rs` is the source of truth for
  `desktop/src/generated/bindings.ts`. Hand-edits to the generated file will be clobbered.

### Rust Core

- `crates/tungstn-ipc-types/` owns stable frontend-facing wire DTOs and neutral `JsonSchema`
  derives and remains independent of core. Target-language rendering belongs to the node export
  boundary.
- `crates/tungstn-core/src/` owns domain logic, SDK interaction, and conversion into those wire
  DTOs.
- DTOs should live close to the domain module that owns them.
- Large domains should split into focused child modules before they become buckets. Prefer the
  existing `domain.rs` plus `domain/child.rs` layout; do not move code to `mod.rs` for aesthetics.

Rules:

- Avoid unrelated methods accumulating on one handle type.
- Keep `RoomHandle` as the room entry handle and let node commands visibly request the focused
  `Timeline`, `RoomSettings`, `RoomMembers`, or `RoomEmoticons` capability they use. Place command
  adapters and core implementation details in domain-owned child modules. Remove an exact
  `RoomHandle` compatibility forward only after its callers use the focused owner and regression
  coverage freezes the same permissions, errors, events, and serialization.
- Resolve an authenticated client once into a concrete, cloneable, generation-bound handle. A
  capability handle must retain the exact runtime/session generation rather than store an ID and
  re-query a global manager.
- Document whether a retained handle is a generation snapshot or a revocable lease. Current
  `AuthenticatedClient`, profile, and homeserver-capability handles are snapshots: same-ID
  replacement never retargets them, and registry removal does not revoke already-resolved work.
- Keep compatibility methods as thin domain-local delegates while callers migrate. Do not retain
  `ClientManager` inside a capability handle or expose the raw SDK client through the new API.
- For one concrete SQLite implementation, prefer one cloneable repository that owns its path and
  shared write coordination. Services and workers should retain that capability instead of
  reconstructing storage details. Keep adaptation above it and dependencies one-way
  (`adapter -> repository -> persistence/db`); add a repository trait only when a real alternate
  backend or volatile external boundary exists.
- At an SDK timeline boundary, adapt concrete SDK items once into named SDK-free internal values.
  Keep content/state formatting in the adapter, pure projection below that boundary, and
  registry/subscription lifecycle above it. Do not introduce an adapter trait or factory until a
  real alternate implementation or construction policy exists.
- Let one concrete SDK mirror own the exact vector returned by `subscribe()` and apply each
  complete SDK diff batch before conversion. Let one SDK-free projection owner retain local-echo
  reconciliation state and its projected bridge items so diff calculation and state replacement
  are one operation. Do not resnapshot from `timeline.items()`, merge `/messages` as a second live
  authority, or expose SDK/JSON parsing below the adapter.
- Keep pending timeline candidates distinct from installed generation authority inside one
  generation registry. Reservation and claim guards must cancel abandoned candidates, an active
  sink must remain valid while a replacement prepares, and installation must drain the old
  activity authority before activating the replacement. The replacement's initial index batch
  must precede live stream polling; retired sessions may not emit public diffs or enqueue search
  mutations.
- Let each installed timeline session own its exact live-worker join handle and the runtime that
  spawned it. Explicit close, replacement, unsubscribe, and terminal shutdown must transfer that
  worker into cancellation-safe abort-and-join coordination. Node-side leases must use generation
  watermarks and broad-close barriers so a delayed older open or stale subscription cleanup cannot
  remove a later reopen.
- A terminal async drain must not leave its only join capability in a cancelable caller. Move the
  join handle into lifecycle-owned coordination, cache the result for concurrent/retried callers,
  and quiesce all producers before starting the drain. Long-lived task sets must reap completed
  tasks during normal operation as well as abort/join remaining work at shutdown.
- Do not treat `Timeline::items()` immediately after focused Matrix SDK pagination as a coherent
  post-pagination snapshot. The SDK applies the broadcast in a separate projection task; code
  that promises after-counts or boundary IDs needs an explicit operation acknowledgment, not a
  sleep, scheduler yield, polling loop, or blind wait for one visible diff.
- Put compatibility adapters and larger test suites in child modules beside the domain logic,
  rather than creating generic `handles/`, `traits/`, or service-locator directories.
- Keep small, implementation-local unit tests in the owning source file when that improves
  navigation. Split broader lifecycle, protocol, concurrency, platform, or shared-fixture suites
  when their scope or configuration forms a useful boundary. A child named `tests.rs` is fine when
  its parent path already supplies the context; give crate-level integration test binaries
  descriptive feature names under `tests/`.
- Split parsing/serialization helpers away from mutation logic and command glue.
- Keep core usable independently of the node crate.

## Rust Quality And Idiomatic Design

The default Rust design is concrete types, focused modules, ownership expressed in the type
system, and plain functions. Add a trait only when a real volatile boundary needs substitution;
add a factory only at a construction boundary; do not add a dependency-injection framework,
service locator, or wrapper trait that merely mirrors `matrix-sdk`. A retained port must be used by
production code as well as tests.

The following rules are enforced by `cargo xtask check-rust` and CI:

- All workspace members inherit the root `[workspace.lints]` policy. The Windows shortcut adapter
  is a normal workspace member rather than a separately configured crate.
- Cargo denies compiler and Clippy warnings for local packages. The workspace uses Rust 1.97.0,
  edition 2024, and dependency resolver 3.
- Default Clippy correctness, style, complexity, and performance lints remain active. Additional
  gates reject unexplained suppressions, debug/stub macros, undocumented unsafe blocks, needless
  collections, redundant clones, unused async functions, oversized futures/stack allocations,
  and `unwrap` without diagnostic context.
- Cognitive complexity uses a deliberately conservative starting threshold of 50. Treat a finding
  as a prompt to review control flow and responsibility, not as a reason to split cohesive code
  mechanically. The workspace does not enforce numeric file or function length limits.
- Unsafe Rust is denied workspace-wide. Narrowly scoped `#[allow(unsafe_code, reason = "...")]`
  exceptions are restricted to OS, FFI, GPU-surface, Node-API, and platform storage boundaries
  (currently in `tungstn-audio-macos`, `tungstn-audio-windows`, `tungstn-core`,
  `tungstn-global-shortcuts-macos`, `tungstn-global-shortcuts-windows`,
  `tungstn-media-presentation-protocol`, `tungstn-media-presenter-node`,
  `tungstn-system-helper`, `tungstn-video-decode-worker`, `tungstn-video-linux`,
  `tungstn-video-macos`, and `tungstn-video-windows`). Each unsafe block
  must document the invariant that makes it sound, and `unsafe_op_in_unsafe_fn` remains denied.
- Prefer `#[expect(lint, reason = "...")]` for known, deterministic debt. Use `#[allow]` only when
  conditional compilation or an external interface makes the lint nondeterministic. Suppressions
  must be item-scoped and reasoned; blanket Clippy group suppressions are prohibited.
- Do not enable complete `clippy::pedantic`, `clippy::nursery`, or `clippy::restriction` groups.
  Cherry-pick a lint only after measuring its current findings and proving that its fixes improve
  readability, correctness, or maintainability without changing business behavior.

Rust 1.97 is pinned because it is the current stable compiler and provides Cargo's cache-neutral
warning policy. Resolver 3 is explicit because this is a virtual edition-2024 workspace. Primary
references: [Rust 1.97 release](https://blog.rust-lang.org/2026/07/09/Rust-1.97.0/),
[Cargo warning configuration](https://doc.rust-lang.org/cargo/reference/config.html#buildwarnings),
[workspace lint inheritance](https://doc.rust-lang.org/cargo/reference/workspaces.html#the-lints-table),
and [resolver 3](https://doc.rust-lang.org/stable/edition-guide/rust-2024/cargo-resolver.html).

### Rust refactor gate

Before changing an existing Rust boundary or orchestration path:

1. Add or identify regression tests that freeze the affected responses, events, persistence, task
   lifecycle, and platform behavior.
2. Run `cargo xtask check-rust` and keep the baseline green.
3. Make the smallest behavior-preserving change that improves ownership or readability.
4. Do not add a lint expectation without a written reason and a linked follow-up item where
   extraction remains necessary.

## Module Cohesion And Source Layout

- Split modules when they mix independently changing responsibilities, obscure ownership, or make
  behavior difficult to test and review.
- Keep cohesive implementations together when an additional file would add navigation overhead
  without introducing a meaningful domain, lifecycle, protocol, platform, or test boundary.
- Treat substantial growth as a review prompt: identify the responsibility being added and decide
  whether it belongs with the existing owner. Physical line count alone is not a merge blocker.
- Frontend lint reports files over 800 lines as advisory cohesion review notes, including in
  strict mode. Import boundaries, hooks, platform access, and other lint findings remain gates.
- Compatibility shims, routing leaves, and implementation-local tests may be inlined when doing so
  improves navigation while preserving their logical module paths and privacy boundaries.
- Keep generated code, FFI and platform adapters, shared fixtures, and independently configured
  test suites separate when their source boundary communicates useful ownership or build policy.

## Extraction Rules

- Extract structure first, then simplify logic, then optimize.
- Every reducer/helper extraction should preserve behavior unless explicitly labeled otherwise.
- Moved pure logic should gain tests as soon as the relevant harness exists.
- New feature modules should decide where tests will live before they start growing.

## Review Checklist

Use these prompts in review:

- Does this change increase or reduce mixed responsibility?
- Does this code belong in a feature module instead of a shared layer?
- Did a store absorb reducer/helper logic that should be split out?
- Did a node command absorb business logic that belongs in `tungstn-core`?
- Did this change add a distinct responsibility to a module that already has a clear owner?
- Did a Rust lint exception use a narrow `#[expect]` with a useful reason?
- Is new unsafe code confined to an existing FFI adapter with a reviewed safety invariant?
- Were behavior fixtures added before changing an orchestration or protocol boundary?
