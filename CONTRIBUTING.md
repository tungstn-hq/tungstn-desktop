# Contributing to Tungstn

Thank you for your interest in contributing to Tungstn. Before opening a pull request, read [docs/architecture-rules.md](docs/architecture-rules.md) for module ownership, layer boundaries (`desktop -> node -> core`), and Rust lint rules.

## Before Opening a Pull Request

External pull requests require prior maintainer approval in an issue:

1. Open an issue (or comment on an existing one) describing the bug or proposed change and wait for a maintainer to add the `pr-welcome` label.
2. Reference that open issue in your PR description using a GitHub closing keyword (for example, `Closes #123` or `Fixes #123`).

Pull requests from outside collaborators that do not link to an open `pr-welcome` issue in this repository are closed automatically. Once an issue is approved and linked, you can reopen your PR or open a new one.

## Development Setup

1. Install the required toolchains:
   - **Rust `1.101.0`** with `rustfmt` and `clippy` (pinned in [rust-toolchain.toml](rust-toolchain.toml))
   - **Node.js `22+`** and **`pnpm` `11.6.0+`** (CI uses Node `22` and `pnpm@11.6.0`)
   - **Python `3`** (for Exiv2 staging and pinned FFmpeg builds)
   - Platform prerequisites documented in [README.md](README.md#prerequisites) (Linux dev libraries, Xcode `26.2` on macOS, or MSVC on Windows)
2. Verify your host environment:
   ```sh
   cargo xtask doctor
   ```
3. Install frontend dependencies:
   ```sh
   pnpm --dir desktop install --frozen-lockfile
   ```
4. Launch the development app (Vite + Electron + Rust sidecars):
   ```sh
   pnpm --dir desktop electron:dev
   ```
5. Enable the repository Git hooks (optional, recommended):
   ```sh
   git config core.hooksPath .githooks
   ```
   - `pre-commit`: runs `rustfmt --check` on staged `.rs` files and formatting + TS/TSX/JS/JSON syntax checks on staged `desktop/` files (<1s; skipped when unrelated files are staged).
   - `pre-push`: on feature branches, runs `CARGO_BUILD_WARNINGS=deny cargo xtask check-rust --only lint` when pushed commits touch Rust/Cargo files, static frontend checks (`username-fonts:check`, `format:check`, `egress:check`, `url-tracking:check`, `licenses:check:frontend`, `generated:headers`, `i18n:check`, `i18n:types:check`, `lint:frontend`, `lint:oxlint`, `deadcode:check`, `typecheck`, `typecheck:electron`) plus `vitest related` when pushed commits touch `desktop/`, and `ruby .github/check-action-pins.rb` when workflows change. On pushes to `main` or `v*` release tags, upgrades to full CI parity (`CARGO_BUILD_WARNINGS=deny cargo xtask check-rust` for Rust changes and `pnpm --dir desktop check` including the full Vitest suite for frontend changes). Bypass once with `--no-verify`.

## Supply-Chain & Dependency Rules

- `desktop/pnpm-workspace.yaml` enforces a 30-day minimum release age (`minimumReleaseAgeStrict: true`), `trustPolicy: no-downgrade`, `blockExoticSubdeps: true`, and `strictDepBuilds: true`. Avoid adding new dependencies or age exceptions unless necessary and justified in the PR description.
- GitHub Actions workflow pins are checked by `.github/check-action-pins.rb` (40-character commit SHAs for `uses:`, SHA-256 digests for `docker://`).
- If you add, remove, or update any runtime npm package or Cargo crate, regenerate the bundled third-party notice inventories:
  ```sh
  pnpm --dir desktop licenses:generate
  ```
- If you change native release inputs (Electron, `sharp`/`sharp-libvips`, `@adguard/tsurlfilter`, `@adguard/scriptlets`, `chiptune3`/`libopenmpt`, WebRTC, or FFmpeg), update the corresponding source pins in `desktop/scripts/desktop-source-inputs.json` or the FFmpeg build scripts (`build-linux-ffmpeg.py`, `build-macos-ffmpeg.py`) and verify [LICENSING.md](LICENSING.md).

## Required Checks

Run the checks relevant to your change before opening a PR:

```sh
# Full Rust + frontend gate
cargo xtask check

# Rust only (Exiv2 staging, pinned FFmpeg on Linux/macOS, fmt, clippy, tests, rustdoc, bindings)
cargo xtask check-rust

# Frontend only (fonts, formatting, URL tracking, generated headers, notices, i18n, lint, oxlint, knip, typecheck, vitest)
cargo xtask check-frontend
# or:
pnpm --dir desktop check

# Optional deeper dead-code, feature-powerset, and coverage audits
cargo xtask audit-rust                      # cargo-shear + cargo-hack feature powerset
cargo xtask audit-rust --only coverage      # cargo-llvm-cov summary (add --branch for nightly branch coverage)
pnpm --dir desktop deadcode:audit           # knip unused exports & exported types
pnpm --dir desktop lint:oxlint:branches     # oxlint --type-aware no-unnecessary-condition audit
```

### Regenerating Generated Files

Never hand-edit generated files — regenerate them from their source of truth:

- **Rust ↔ TypeScript IPC bindings** (`desktop/src/generated/bindings.ts`, `desktop/electron/core-command-ids.ts`):
  ```sh
  cargo test -p tungstn-node export_bindings
  ```
- **Bundled open-source notices** (`LICENSES/openmpt/LICENSE.txt`, `LICENSES/third-party-npm.json`, `LICENSES/third-party-cargo.json`):
  ```sh
  pnpm --dir desktop licenses:generate
  pnpm --dir desktop licenses:check
  ```
- **Localization catalogs & types** (`desktop/src/i18n/locales/*/translation.json`, `desktop/src/generated/i18next.d.ts`, `desktop/src/generated/resources.d.ts`):
  ```sh
  pnpm --dir desktop i18n:extract
  pnpm --dir desktop i18n:types
  ```
  See [desktop/src/i18n/README.md](desktop/src/i18n/README.md) for the full localization workflow and Weblate configuration.
- **AdGuard URL tracking filter rules** (`desktop/vendor/url-tracking/`):
  ```sh
  pnpm --dir desktop url-tracking:update
  pnpm --dir desktop url-tracking:check
  ```
  See [desktop/vendor/url-tracking/README.md](desktop/vendor/url-tracking/README.md) for the compatibility policy.

## Pull Request Guidelines

- Keep pull requests focused and follow the checklist in [.github/PULL_REQUEST_TEMPLATE.md](.github/PULL_REQUEST_TEMPLATE.md).
- Keep business logic inside `crates/tungstn-core`; `crates/tungstn-node` commands should remain thin dispatch adapters that return sanitized errors.
- Add or update regression tests for behavior changes, IPC boundaries, persistence, or lifecycle code.
- Compiler, Clippy, and rustdoc warnings are denied workspace-wide (`CARGO_BUILD_WARNINGS=deny` / `.cargo/config.toml`). Use narrow, item-scoped `#[expect(lint, reason = "...")]` attributes rather than blanket suppressions.
- Frontend files over 800 lines emit advisory cohesion review notes; treat them as prompts to inspect responsibility rather than splitting cohesive code mechanically.

## Security Issues

Do not submit security vulnerabilities via public issues or pull requests. See [SECURITY.md](SECURITY.md).

## Licensing

By contributing code to Tungstn, you agree that your contributions may be distributed under the repository's licensing terms: `GPL-3.0-or-later` for Tungstn-authored source code and `GPL-3.0-only` for the combined desktop application. See [LICENSE](LICENSE) and [LICENSING.md](LICENSING.md) for details.
