//! xtask — project-level build automation.
//!
//! Run with `cargo xtask <command>` from anywhere in the workspace.

use std::{
    collections::HashSet,
    env,
    ffi::OsString,
    fs,
    path::{Path, PathBuf},
    process::Command,
};

use anyhow::{Context, Result, bail};
use clap::{Parser, Subcommand, ValueEnum};

mod egress_audit;
mod rust_source_consolidation;
mod toolchain_doctor;

#[derive(Parser)]
#[command(about = "Tungstn build automation")]
struct Cli {
    #[command(subcommand)]
    command: Cmd,
}

#[derive(Subcommand)]
enum Cmd {
    /// Validate the host tools required to build Tungstn.
    Doctor {
        /// Check only the platform-native compiler and SDK.
        #[arg(long)]
        native_only: bool,
    },
    /// Run formatting, lint, type, and test checks.
    Check,
    /// Run Rust formatting, lint, and test checks.
    CheckRust {
        /// Restrict execution to a subset of Rust checks for parallel CI jobs.
        #[arg(long, value_enum, default_value_t = RustCheckScope::All)]
        only: RustCheckScope,
    },
    /// Run optional Rust static-analysis and coverage audits (cargo-shear, cargo-hack, cargo-llvm-cov).
    AuditRust {
        /// Restrict execution to a specific Rust audit scope.
        #[arg(long, value_enum, default_value_t = RustAuditScope::All)]
        only: RustAuditScope,
        /// Measure branch coverage with nightly when running the coverage scope.
        #[arg(long)]
        branch: bool,
    },
    /// Run frontend formatting, lint, type, and test checks.
    CheckFrontend,
    /// Inventory or inline explicitly selected external Rust modules.
    ConsolidateRustModules {
        /// Module selection in `path/to/parent.rs::module_name` form.
        #[arg(long = "module", value_name = "PARENT::MODULE")]
        modules: Vec<String>,
        /// Apply the selected transformations. Without this flag the command is read-only.
        #[arg(long)]
        apply: bool,
    },
    /// Build the release desktop sidecar binaries.
    BuildSidecars,
    /// Build and package the desktop app for Linux (AppImage).
    BuildLinux,
    /// Build and package the desktop app for macOS (DMG and updater ZIP).
    BuildMac,
    /// Build and package the desktop app for Windows (nsis installer).
    BuildWin,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, ValueEnum)]
enum RustCheckScope {
    /// Run all Rust checks (formatting, clippy, tests, docs, and bindings).
    All,
    /// Run formatting, egress/telemetry audit, clippy, and rustdoc checks.
    Lint,
    /// Run workspace tests and generated-bindings verification.
    Test,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, ValueEnum)]
enum RustAuditScope {
    /// Run static Rust audits (`cargo shear` and `cargo hack` feature-powerset Clippy).
    All,
    /// Check for unused or misplaced workspace dependencies (`cargo shear`).
    Deps,
    /// Run Clippy across every feature combination (`cargo hack --feature-powerset`).
    Features,
    /// Measure test coverage (`cargo llvm-cov --summary-only`; pass `--branch` for nightly branch coverage).
    Coverage,
}

#[derive(Clone, Copy)]
enum PackageMode {
    Smoke,
    Installer,
}

impl PackageMode {
    fn from_env() -> Result<Self> {
        match env::var("TUNGSTN_PACKAGE_MODE") {
            Ok(value) => match value.as_str() {
                "smoke" => Ok(Self::Smoke),
                "installer" => Ok(Self::Installer),
                other => bail!(
                    "unsupported TUNGSTN_PACKAGE_MODE={other:?}; expected \"smoke\" or \"installer\""
                ),
            },
            Err(env::VarError::NotPresent) => Ok(Self::Installer),
            Err(env::VarError::NotUnicode(_)) => {
                bail!("TUNGSTN_PACKAGE_MODE must be valid Unicode")
            }
        }
    }

    fn linux_args(self) -> Vec<&'static str> {
        match self {
            Self::Smoke => vec!["--linux", "dir"],
            Self::Installer => vec!["--linux", "AppImage", "--x64"],
        }
    }

    fn mac_args(self) -> Vec<&'static str> {
        match self {
            Self::Smoke => vec!["--mac", "dir"],
            Self::Installer => vec!["--mac", "dmg", "zip", "--arm64"],
        }
    }

    fn windows_args(self) -> Vec<&'static str> {
        match self {
            Self::Smoke => vec!["--win", "dir"],
            Self::Installer => vec!["--win", "nsis", "--x64"],
        }
    }
}

fn main() -> Result<()> {
    let cli = Cli::parse();
    let root = workspace_root();
    let desktop = root.join("desktop");

    match cli.command {
        Cmd::Doctor { native_only } => {
            if native_only {
                toolchain_doctor::check_native_toolchain(&root)?;
            } else {
                toolchain_doctor::run(&root)?;
            }
        }
        Cmd::Check => {
            check_project(&root, &desktop)?;
        }
        Cmd::CheckRust { only } => {
            check_rust_project(&root, only)?;
        }
        Cmd::AuditRust { only, branch } => {
            audit_rust_project(&root, only, branch)?;
        }
        Cmd::CheckFrontend => {
            check_frontend_project(&desktop)?;
        }
        Cmd::ConsolidateRustModules { modules, apply } => {
            rust_source_consolidation::run(&root, &modules, apply)?;
        }
        Cmd::BuildSidecars => {
            build_sidecar(&root)?;
        }
        Cmd::BuildLinux => {
            let package_mode = PackageMode::from_env()?;
            let platform_args = package_mode.linux_args();
            build_sidecar(&root)?;
            build_desktop(&desktop)?;
            electron_builder(&desktop, &platform_args)?;
        }
        Cmd::BuildMac => {
            let package_mode = PackageMode::from_env()?;
            let platform_args = package_mode.mac_args();
            build_sidecar(&root)?;
            build_macos_icons(&desktop)?;
            build_desktop(&desktop)?;
            bundle_macos_sidecar(&desktop)?;
            electron_builder(&desktop, &platform_args)?;
        }
        Cmd::BuildWin => {
            let package_mode = PackageMode::from_env()?;
            let platform_args = package_mode.windows_args();
            build_sidecar(&root)?;
            build_desktop(&desktop)?;
            electron_builder(&desktop, &platform_args)?;
        }
    }

    Ok(())
}

// ── Steps ────────────────────────────────────────────────────────────────────

fn check_project(root: &Path, desktop: &Path) -> Result<()> {
    check_rust_project(root, RustCheckScope::All)?;
    check_frontend_project(desktop)
}

fn check_rust_project(root: &Path, scope: RustCheckScope) -> Result<()> {
    let run_lint = matches!(scope, RustCheckScope::All | RustCheckScope::Lint);
    let run_test = matches!(scope, RustCheckScope::All | RustCheckScope::Test);

    // Compare generation with the working tree, including intentional changes
    // that have not yet been committed. The export test below rewrites both files.
    let generated_paths = [
        "desktop/src/generated/bindings.ts",
        "desktop/electron/core-command-ids.ts",
    ];
    let generated_before = if run_test {
        generated_paths
            .iter()
            .map(|path| std::fs::read(root.join(path)))
            .collect::<std::io::Result<Vec<_>>>()?
    } else {
        Vec::new()
    };
    toolchain_doctor::check_native_toolchain(root)?;
    if run_test {
        run(python_command()?
            .arg("desktop/scripts/stage-image-tools.py")
            .current_dir(root))
        .context("stage pinned image tools for qualification tests failed")?;
    }
    if cfg!(target_os = "macos") {
        run(python_command()?
            .arg("desktop/scripts/build-macos-ffmpeg.py")
            .current_dir(root))
        .context("building pinned encoder dependencies for feature checks failed")?;
    }
    if cfg!(target_os = "linux") {
        run(python_command()?
            .arg("desktop/scripts/build-linux-ffmpeg.py")
            .current_dir(root))
        .context("building pinned decoder dependencies failed")?;
    }
    if cfg!(target_os = "windows") {
        run(python_command()?
            .arg("desktop/scripts/build-windows-ffmpeg.py")
            .current_dir(root))
        .context("building pinned Windows decoder dependencies failed")?;
    }

    if run_lint {
        egress_audit::run(root).context("Rust egress and telemetry audit failed")?;

        run(Command::new("cargo")
            .args(["fmt", "--all", "--", "--check"])
            .current_dir(root))
        .context("cargo fmt check failed")?;

        run(Command::new("cargo")
            .args([
                "clippy",
                "--workspace",
                "--all-targets",
                "--all-features",
                "--no-deps",
                "--locked",
            ])
            .current_dir(root))
        .context("cargo clippy failed")?;
    }

    if run_test {
        run(Command::new("cargo")
            .args(["test", "--workspace", "--all-features", "--locked"])
            .current_dir(root))
        .context("cargo test failed")?;
    }

    if run_lint {
        run(Command::new("cargo")
            .args([
                "doc",
                "--workspace",
                "--all-features",
                "--no-deps",
                "--document-private-items",
                "--locked",
            ])
            .env("RUSTDOCFLAGS", "-Dwarnings")
            .current_dir(root))
        .context("cargo doc failed")?;
    }

    if run_test {
        for (path, before) in generated_paths.iter().zip(generated_before) {
            if before != std::fs::read(root.join(path))? {
                bail!(
                    "generated Rust bindings are stale: {path}; run `cargo test -p tungstn-node export_bindings`"
                );
            }
        }
    }
    Ok(())
}

fn check_frontend_project(desktop: &Path) -> Result<()> {
    run(pnpm_command()?.arg("check").current_dir(desktop)).context("pnpm check failed")
}

fn audit_rust_project(root: &Path, scope: RustAuditScope, branch: bool) -> Result<()> {
    let run_deps = matches!(scope, RustAuditScope::All | RustAuditScope::Deps);
    let run_features = matches!(scope, RustAuditScope::All | RustAuditScope::Features);
    let run_coverage = matches!(scope, RustAuditScope::Coverage);

    if branch && !run_coverage {
        bail!("--branch is only supported with `cargo xtask audit-rust --only coverage`");
    }

    if run_deps {
        ensure_cargo_subcommand(
            "shear",
            "cargo install --locked cargo-shear (v1.14+ requires rustc 1.98+ to build)",
        )?;
        run(Command::new("cargo").arg("shear").current_dir(root)).context("cargo shear failed")?;
    }

    if run_features {
        ensure_cargo_subcommand("hack", "cargo install --locked cargo-hack")?;
        run(Command::new("cargo")
            .args([
                "hack",
                "clippy",
                "--workspace",
                "--feature-powerset",
                "--no-deps",
                "--locked",
            ])
            .current_dir(root))
        .context("cargo hack feature-powerset clippy failed")?;
    }

    if run_coverage {
        ensure_cargo_subcommand(
            "llvm-cov",
            "cargo install --locked cargo-llvm-cov && rustup component add llvm-tools-preview",
        )?;
        let mut cmd = Command::new("cargo");
        if branch {
            cmd.arg("+nightly");
        }
        cmd.args([
            "llvm-cov",
            "--workspace",
            "--all-features",
            "--locked",
            "--summary-only",
        ]);
        if branch {
            cmd.arg("--branch");
        }
        run(cmd.current_dir(root)).context("cargo llvm-cov failed")?;
    }

    Ok(())
}

fn ensure_cargo_subcommand(subcommand: &str, install_hint: &str) -> Result<()> {
    let output = Command::new("cargo")
        .args([subcommand, "--version"])
        .output()
        .with_context(|| format!("failed to probe `cargo {subcommand}`"))?;
    if output.status.success() {
        return Ok(());
    }
    bail!("`cargo {subcommand}` is not installed; install with: {install_hint}");
}

fn build_sidecar(root: &Path) -> Result<()> {
    toolchain_doctor::check_native_toolchain(root)?;
    run(python_command()?
        .args(["desktop/scripts/stage-image-tools.py", "--release"])
        .current_dir(root))
    .context("stage pinned image preparation tools failed")?;

    let macos_ffmpeg = cfg!(target_os = "macos")
        && std::env::var("TUNGSTN_MACOS_ENCODER").as_deref() == Ok("ffmpeg");

    if should_skip_sidecar_build() && !macos_ffmpeg {
        let missing_binaries = missing_sidecar_binaries(root);
        if missing_binaries.is_empty() {
            println!("info: using cached sidecar binaries");
            return Ok(());
        }

        eprintln!(
            "warning: TUNGSTN_SKIP_SIDECAR_BUILD was set, but cached sidecar binaries were missing: {}; rebuilding",
            missing_binaries
                .iter()
                .map(|path| path.display().to_string())
                .collect::<Vec<_>>()
                .join(", ")
        );
    }

    let mut packages = vec![
        "build",
        "-p",
        "tungstn-node",
        "-p",
        "tungstn-system-helper",
        "-p",
        "tungstn-video-worker",
    ];
    if cfg!(any(
        target_os = "macos",
        target_os = "linux",
        target_os = "windows"
    )) {
        packages.extend(["-p", "tungstn-media-presenter-node"]);
    }
    if cfg!(target_os = "linux") {
        run(python_command()?
            .arg("desktop/scripts/build-linux-ffmpeg.py")
            .current_dir(root))
        .context("building pinned FFmpeg failed")?;
        packages.extend(["-p", "tungstn-video-decode-worker"]);
    }
    if cfg!(target_os = "windows") {
        run(python_command()?
            .arg("desktop/scripts/build-windows-ffmpeg.py")
            .current_dir(root))
        .context("building pinned Windows FFmpeg failed")?;
        packages.extend(["-p", "tungstn-video-decode-worker"]);
    }
    if macos_ffmpeg {
        run(python_command()?
            .arg("desktop/scripts/build-macos-ffmpeg.py")
            .current_dir(root))
        .context("building pinned VideoToolbox encoder dependencies failed")?;
        packages.extend(["--features", "tungstn-video-worker/ffmpeg-videotoolbox"]);
    }
    packages.extend(["--release", "--locked"]);
    let mut cmd = Command::new("cargo");
    cmd.args(packages).current_dir(root);

    if std::env::var_os("TUNGSTN_RELEASE_LTO").is_none() {
        cmd.env("CARGO_PROFILE_RELEASE_LTO", "false")
            .env("CARGO_PROFILE_RELEASE_CODEGEN_UNITS", "16");
    }

    run(&mut cmd).context("cargo build sidecars failed")?;
    if cfg!(target_os = "macos") {
        run(Command::new("node")
            .args(["desktop/scripts/stage-macos-video.mjs", "--release"])
            .current_dir(root))
        .context("staging private VideoToolbox encoder libraries failed")?;
    }
    if cfg!(target_os = "linux") {
        run(Command::new("node")
            .args(["desktop/scripts/stage-linux-video.mjs", "--release"])
            .current_dir(root))
        .context("staging pinned FFmpeg failed")?;
        run(Command::new("node")
            .args(["desktop/scripts/build-linux-sharp-audit.mjs", "--release"])
            .current_dir(root))
        .context("building Linux sharp isolation library failed")?;
    }
    if cfg!(target_os = "windows") {
        run(Command::new("node")
            .args(["desktop/scripts/stage-windows-video.mjs", "--release"])
            .current_dir(root))
        .context("staging pinned Windows FFmpeg failed")?;
    }
    if cfg!(any(
        target_os = "macos",
        target_os = "linux",
        target_os = "windows"
    )) {
        run(Command::new("node")
            .args(["desktop/scripts/stage-media-presenter.mjs", "--release"])
            .current_dir(root))
        .context("staging native media presenter failed")?;
    }
    Ok(())
}

fn should_skip_sidecar_build() -> bool {
    matches!(
        env::var("TUNGSTN_SKIP_SIDECAR_BUILD").as_deref(),
        Ok("1" | "true" | "yes")
    )
}

fn missing_sidecar_binaries(root: &Path) -> Vec<PathBuf> {
    sidecar_binary_paths(root)
        .into_iter()
        .filter(|path| !path.is_file())
        .collect()
}

fn sidecar_binary_paths(root: &Path) -> Vec<PathBuf> {
    let target_dir = root.join("target").join("release");
    let exe_suffix = env::consts::EXE_SUFFIX;
    let mut paths = vec![
        target_dir.join(format!("tungstn-node{exe_suffix}")),
        target_dir.join(format!("tungstn-system-helper{exe_suffix}")),
        target_dir.join(format!("tungstn-video-worker{exe_suffix}")),
    ];
    if cfg!(any(
        target_os = "macos",
        target_os = "linux",
        target_os = "windows"
    )) {
        paths.push(target_dir.join("tungstn-media-presenter.node"));
    }
    if cfg!(target_os = "linux") {
        paths.push(target_dir.join("tungstn-video-decode-worker"));
        paths.push(target_dir.join("native-video-ffmpeg/build-manifest.json"));
        paths.push(target_dir.join("tungstn-sharp-audit.so"));
    }
    if cfg!(target_os = "windows") {
        paths.push(target_dir.join("tungstn-video-decode-worker.exe"));
        paths.push(target_dir.join("native-video-ffmpeg/build-manifest.json"));
    }
    paths
}

/// macOS only: compile the .iconset folder into a .icns file.
fn build_macos_icons(desktop: &Path) -> Result<()> {
    let icns = desktop.join("assets/icons/icon.icns");
    if icns.exists() {
        return Ok(());
    }

    run(Command::new("iconutil")
        .args([
            "-c",
            "icns",
            "assets/icons/icon.iconset",
            "-o",
            "assets/icons/icon.icns",
        ])
        .current_dir(desktop))
    .context("iconutil failed — are you running on macOS?")
}

fn build_desktop(desktop: &Path) -> Result<()> {
    if should_skip_desktop_build() {
        let missing_outputs = missing_desktop_build_outputs(desktop);
        if missing_outputs.is_empty() {
            println!("info: using cached desktop web bundle");
            return Ok(());
        }

        eprintln!(
            "warning: TUNGSTN_SKIP_DESKTOP_BUILD was set, but desktop build outputs were missing: {}; rebuilding",
            missing_outputs
                .iter()
                .map(|path| path.display().to_string())
                .collect::<Vec<_>>()
                .join(", ")
        );
    }

    let script = env::var("TUNGSTN_DESKTOP_BUILD_SCRIPT").unwrap_or_else(|_| "build".to_owned());
    run(pnpm_command()?.arg(&script).current_dir(desktop))
        .with_context(|| format!("pnpm {script} failed"))
}

fn should_skip_desktop_build() -> bool {
    matches!(
        env::var("TUNGSTN_SKIP_DESKTOP_BUILD").as_deref(),
        Ok("1" | "true" | "yes")
    )
}

fn missing_desktop_build_outputs(desktop: &Path) -> Vec<PathBuf> {
    [
        desktop.join("dist").join("index.html"),
        desktop.join("electron-dist").join("main.js"),
    ]
    .into_iter()
    .filter(|path| !path.is_file())
    .collect()
}

fn bundle_macos_sidecar(desktop: &Path) -> Result<()> {
    run(Command::new("node")
        .args(["scripts/macos-sidecar-bundle.mjs", "--release"])
        .current_dir(desktop))
    .context("macOS sidecar bundling failed")
}

fn electron_builder(desktop: &Path, platform_args: &[&str]) -> Result<()> {
    let mut args = vec!["electron-builder:signed", "--publish", "never"];
    args.extend_from_slice(platform_args);
    run(pnpm_command()?.args(&args).current_dir(desktop)).context("electron-builder failed")
}

// ── Helpers ──────────────────────────────────────────────────────────────────

const MINIMUM_PNPM_VERSION: PnpmVersion = PnpmVersion {
    major: 11,
    minor: 6,
    patch: 0,
    stable: true,
};

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
struct PnpmVersion {
    major: u64,
    minor: u64,
    patch: u64,
    stable: bool,
}

impl PnpmVersion {
    fn parse(value: &str) -> Option<Self> {
        let value = value.trim().strip_prefix('v').unwrap_or(value.trim());
        let core = value.split(['-', '+']).next()?;
        let mut components = core.split('.');
        let version = Self {
            major: components.next()?.parse().ok()?,
            minor: components.next()?.parse().ok()?,
            patch: components.next()?.parse().ok()?,
            stable: !value.contains('-'),
        };
        components.next().is_none().then_some(version)
    }
}

impl std::fmt::Display for PnpmVersion {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let suffix = if self.stable { "" } else { "-prerelease" };
        write!(
            formatter,
            "{}.{}.{}{suffix}",
            self.major, self.minor, self.patch
        )
    }
}

fn pnpm_command() -> Result<Command> {
    let executable = resolve_pnpm_command()?;
    let mut command = Command::new(&executable);

    // Package scripts invoke pnpm again. Keep those nested invocations on the
    // same compatible installation (which still respects desktop/package.json's
    // packageManager pin) even when an older pnpm appears earlier in PATH.
    if let Some(directory) = executable.parent() {
        let mut paths = vec![directory.to_owned()];
        if let Some(path) = env::var_os("PATH") {
            paths.extend(env::split_paths(&path));
        }
        command.env(
            "PATH",
            env::join_paths(paths).context("could not prepare PATH for pnpm")?,
        );
    }

    Ok(command)
}

fn resolve_pnpm_command() -> Result<PathBuf> {
    let candidates: &[&str] = if cfg!(windows) {
        &["pnpm.cmd", "pnpm.exe", "pnpm"]
    } else {
        &["pnpm"]
    };

    let Some(path) = std::env::var_os("PATH") else {
        bail!("PATH is not set; pnpm {MINIMUM_PNPM_VERSION} or newer is required");
    };

    let mut rejected = Vec::new();
    for directory in std::env::split_paths(&path) {
        for candidate in candidates {
            let command = directory.join(candidate);
            if !command.is_file() {
                continue;
            }

            match pnpm_version(&command) {
                Ok(version) if version >= MINIMUM_PNPM_VERSION => return Ok(command),
                Ok(version) => rejected.push(format!("{} ({version})", command.display())),
                Err(error) => rejected.push(format!("{} ({error:#})", command.display())),
            }
        }
    }

    if rejected.is_empty() {
        bail!("pnpm {MINIMUM_PNPM_VERSION} or newer was not found on PATH");
    }
    bail!(
        "pnpm {MINIMUM_PNPM_VERSION} or newer was not found; rejected installations: {}",
        rejected.join(", ")
    )
}

fn pnpm_version(command: &Path) -> Result<PnpmVersion> {
    let output = Command::new(command)
        .arg("--version")
        .env("pnpm_config_pm_on_fail", "ignore")
        .current_dir(env::temp_dir())
        .output()
        .with_context(|| format!("failed to query {}", command.display()))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        bail!(
            "version check exited with {}: {}",
            output.status,
            stderr.trim()
        );
    }

    let stdout = String::from_utf8(output.stdout).context("pnpm version was not UTF-8")?;
    PnpmVersion::parse(&stdout)
        .with_context(|| format!("unrecognized pnpm version output: {stdout:?}"))
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct PythonVersion {
    major: u64,
    minor: u64,
}

impl PythonVersion {
    fn parse(output: &str) -> Option<Self> {
        let first_line = output.lines().next()?.trim();
        let rest = first_line.strip_prefix("Python ")?;
        let token = rest.split_whitespace().next()?;
        let mut parts = token.split('.');
        let major = parts.next()?.parse().ok()?;
        let minor = parts.next()?.parse().ok()?;
        for extra in parts {
            if !extra
                .bytes()
                .next()
                .is_some_and(|byte| byte.is_ascii_digit())
            {
                return None;
            }
        }
        Some(Self { major, minor })
    }

    fn is_python3(self) -> bool {
        self.major == 3
    }
}

impl std::fmt::Display for PythonVersion {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "{}.{}", self.major, self.minor)
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct PythonInvocation {
    program: PathBuf,
    prefix_args: &'static [&'static str],
}

impl PythonInvocation {
    fn command(&self) -> Command {
        let mut command = Command::new(&self.program);
        command.args(self.prefix_args);
        command
    }

    fn display(&self) -> String {
        if self.prefix_args.is_empty() {
            self.program.display().to_string()
        } else {
            format!("{} {}", self.program.display(), self.prefix_args.join(" "))
        }
    }
}

fn python_command() -> Result<Command> {
    Ok(resolve_python_command()?.command())
}

fn resolve_python_command() -> Result<PythonInvocation> {
    resolve_python_with(
        env::var_os("PYTHON"),
        python_candidates(),
        probe_python_version,
    )
}

fn resolve_python_with<F>(
    configured: Option<OsString>,
    candidates: Vec<PythonInvocation>,
    mut probe: F,
) -> Result<PythonInvocation>
where
    F: FnMut(&PythonInvocation) -> Result<PythonVersion>,
{
    if let Some(configured) = configured {
        let is_blank = configured
            .to_str()
            .is_some_and(|value| value.trim().is_empty());
        if !is_blank {
            let invocation = PythonInvocation {
                program: PathBuf::from(configured),
                prefix_args: &[],
            };
            let version = probe(&invocation)
                .with_context(|| format!("PYTHON={} failed version check", invocation.display()))?;
            if version.is_python3() {
                return Ok(invocation);
            }
            bail!(
                "PYTHON={} reported Python {version}, but Python 3 is required",
                invocation.display()
            );
        }
    }

    let mut rejected = Vec::new();
    for invocation in candidates {
        match probe(&invocation) {
            Ok(version) if version.is_python3() => return Ok(invocation),
            Ok(version) => rejected.push(format!("{} (Python {version})", invocation.display())),
            Err(error) => rejected.push(format!("{} ({error:#})", invocation.display())),
        }
    }

    if rejected.is_empty() {
        bail!("Python 3 was not found on PATH; install Python 3 or set PYTHON");
    }
    bail!(
        "Python 3 was not found; rejected candidates: {}",
        rejected.join(", ")
    )
}

fn python_candidates() -> Vec<PythonInvocation> {
    python_candidates_in_path(env::var_os("PATH").as_deref(), |candidate| {
        fs::symlink_metadata(candidate).is_ok() && !candidate.is_dir()
    })
}

fn python_candidates_in_path(
    path: Option<&std::ffi::OsStr>,
    mut exists: impl FnMut(&Path) -> bool,
) -> Vec<PythonInvocation> {
    let specs: &[(&str, &[&str], &[&str])] = if cfg!(windows) {
        &[
            (
                "python3",
                &["python3.exe", "python3.cmd", "python3.bat", "python3"],
                &[],
            ),
            (
                "python",
                &["python.exe", "python.cmd", "python.bat", "python"],
                &[],
            ),
            ("py", &["py.exe", "py.cmd", "py.bat", "py"], &["-3"]),
        ]
    } else {
        &[("python3", &["python3"], &[]), ("python", &["python"], &[])]
    };

    let Some(path) = path else {
        return specs
            .iter()
            .map(|(fallback, _, prefix_args)| PythonInvocation {
                program: PathBuf::from(fallback),
                prefix_args,
            })
            .collect();
    };

    let directories: Vec<PathBuf> = env::split_paths(path).collect();
    let mut candidates = Vec::new();
    let mut seen = HashSet::new();
    for (fallback, names, prefix_args) in specs {
        let mut found_for_spec = false;
        for directory in &directories {
            if directory.as_os_str().is_empty() {
                continue;
            }
            for name in *names {
                let candidate = directory.join(name);
                if exists(&candidate) {
                    found_for_spec = true;
                    if seen.insert((candidate.clone(), *prefix_args)) {
                        candidates.push(PythonInvocation {
                            program: candidate,
                            prefix_args,
                        });
                    }
                }
            }
        }
        if cfg!(windows) && !found_for_spec {
            let candidate = PathBuf::from(fallback);
            if seen.insert((candidate.clone(), *prefix_args)) {
                candidates.push(PythonInvocation {
                    program: candidate,
                    prefix_args,
                });
            }
        }
    }
    candidates
}

fn probe_python_version(invocation: &PythonInvocation) -> Result<PythonVersion> {
    let output = invocation
        .command()
        .arg("--version")
        .current_dir(env::temp_dir())
        .output()
        .with_context(|| format!("failed to query {}", invocation.display()))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        bail!(
            "version check exited with {}: {}",
            output.status,
            stderr.trim()
        );
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let version_text = if stdout.trim().is_empty() {
        String::from_utf8_lossy(&output.stderr)
    } else {
        stdout
    };
    PythonVersion::parse(&version_text)
        .with_context(|| format!("unrecognized Python version output: {version_text:?}"))
}

/// Returns the workspace root (two levels above `crates/xtask`).
fn workspace_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("xtask manifest directory should have a crates parent")
        .parent()
        .expect("xtask crates directory should have a workspace parent")
        .to_owned()
}

fn run(cmd: &mut Command) -> Result<()> {
    let status = cmd
        .status()
        .with_context(|| format!("failed to spawn {cmd:?}"))?;
    if !status.success() {
        bail!("{cmd:?} exited with {status}");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::{ffi::OsString, path::PathBuf};

    use anyhow::bail;
    use clap::Parser;

    use super::{
        Cli, Cmd, MINIMUM_PNPM_VERSION, PnpmVersion, PythonInvocation, PythonVersion,
        RustAuditScope, RustCheckScope, python_candidates_in_path, resolve_python_with,
    };

    #[test]
    fn parses_check_rust_scopes() {
        assert!(matches!(
            Cli::try_parse_from(["xtask", "check-rust"]).expect("default scope"),
            Cli {
                command: Cmd::CheckRust {
                    only: RustCheckScope::All
                }
            }
        ));
        assert!(matches!(
            Cli::try_parse_from(["xtask", "check-rust", "--only", "lint"]).expect("lint scope"),
            Cli {
                command: Cmd::CheckRust {
                    only: RustCheckScope::Lint
                }
            }
        ));
        assert!(matches!(
            Cli::try_parse_from(["xtask", "check-rust", "--only", "test"]).expect("test scope"),
            Cli {
                command: Cmd::CheckRust {
                    only: RustCheckScope::Test
                }
            }
        ));
    }

    #[test]
    fn parses_audit_rust_scopes() {
        assert!(matches!(
            Cli::try_parse_from(["xtask", "audit-rust"]).expect("default audit scope"),
            Cli {
                command: Cmd::AuditRust {
                    only: RustAuditScope::All,
                    branch: false,
                }
            }
        ));
        assert!(matches!(
            Cli::try_parse_from(["xtask", "audit-rust", "--only", "deps"]).expect("deps scope"),
            Cli {
                command: Cmd::AuditRust {
                    only: RustAuditScope::Deps,
                    branch: false,
                }
            }
        ));
        assert!(matches!(
            Cli::try_parse_from(["xtask", "audit-rust", "--only", "features"])
                .expect("features scope"),
            Cli {
                command: Cmd::AuditRust {
                    only: RustAuditScope::Features,
                    branch: false,
                }
            }
        ));
        assert!(matches!(
            Cli::try_parse_from(["xtask", "audit-rust", "--only", "coverage", "--branch"])
                .expect("coverage branch scope"),
            Cli {
                command: Cmd::AuditRust {
                    only: RustAuditScope::Coverage,
                    branch: true,
                }
            }
        ));
    }

    #[test]
    fn parses_pnpm_versions() {
        assert_eq!(
            PnpmVersion::parse("11.20.0\n"),
            Some(PnpmVersion {
                major: 11,
                minor: 20,
                patch: 0,
                stable: true,
            })
        );
        assert_eq!(
            PnpmVersion::parse("v12.0.0-rc.1"),
            Some(PnpmVersion {
                major: 12,
                minor: 0,
                patch: 0,
                stable: false,
            })
        );
        assert_eq!(PnpmVersion::parse("11.6"), None);
    }

    #[test]
    fn requires_pnpm_11_6_or_newer() {
        assert!(PnpmVersion::parse("11.5.9").is_some_and(|version| version < MINIMUM_PNPM_VERSION));
        assert!(
            PnpmVersion::parse("11.6.0-rc.1").is_some_and(|version| version < MINIMUM_PNPM_VERSION)
        );
        assert_eq!(PnpmVersion::parse("11.6.0"), Some(MINIMUM_PNPM_VERSION));
        assert!(PnpmVersion::parse("12.0.0").is_some_and(|version| version > MINIMUM_PNPM_VERSION));
    }

    #[test]
    fn parses_python_versions() {
        assert_eq!(
            PythonVersion::parse("Python 3.13.2\r\n"),
            Some(PythonVersion {
                major: 3,
                minor: 13,
            })
        );
        assert_eq!(
            PythonVersion::parse("Python 3.12.0rc1\n"),
            Some(PythonVersion {
                major: 3,
                minor: 12,
            })
        );
        assert_eq!(
            PythonVersion::parse("Python 3.11.9 (main, Apr 10 2024)\n"),
            Some(PythonVersion {
                major: 3,
                minor: 11,
            })
        );
        assert_eq!(
            PythonVersion::parse("Python 3.10\n"),
            Some(PythonVersion {
                major: 3,
                minor: 10,
            })
        );
        assert_eq!(
            PythonVersion::parse("Python 2.7.18\n"),
            Some(PythonVersion { major: 2, minor: 7 })
        );
        assert_eq!(PythonVersion::parse(""), None);
        assert_eq!(
            PythonVersion::parse(
                "Python was not found; run without arguments to install from the Microsoft Store.\n"
            ),
            None
        );
        assert_eq!(PythonVersion::parse("Python 3\n"), None);
        assert_eq!(PythonVersion::parse("Python 3.foo\n"), None);
        assert_eq!(PythonVersion::parse("Python 3.12.foo\n"), None);
        assert_eq!(PythonVersion::parse("ruby 3.3.0\n"), None);
    }

    #[test]
    fn requires_python_3() {
        assert!(PythonVersion::parse("Python 3.13.2").is_some_and(PythonVersion::is_python3));
        assert!(!PythonVersion::parse("Python 2.7.18").is_some_and(PythonVersion::is_python3));
        assert!(!PythonVersion::parse("Python 4.0.0").is_some_and(PythonVersion::is_python3));
    }

    #[test]
    fn skips_broken_or_python2_candidates_and_selects_python3() {
        let windows_stub = PythonInvocation {
            program: PathBuf::from(r"C:\WindowsApps\python3.exe"),
            prefix_args: &[],
        };
        let python2 = PythonInvocation {
            program: PathBuf::from(r"C:\Python27\python.exe"),
            prefix_args: &[],
        };
        let py_launcher = PythonInvocation {
            program: PathBuf::from(r"C:\Windows\py.exe"),
            prefix_args: &["-3"],
        };

        let selected = resolve_python_with(
            None,
            vec![windows_stub.clone(), python2.clone(), py_launcher.clone()],
            |candidate| {
                if candidate == &windows_stub {
                    bail!("os error 1920: The file cannot be accessed by the system");
                }
                if candidate == &python2 {
                    return Ok(PythonVersion { major: 2, minor: 7 });
                }
                Ok(PythonVersion {
                    major: 3,
                    minor: 13,
                })
            },
        )
        .expect("should select working Python 3 candidate");

        assert_eq!(selected, py_launcher);
    }

    #[test]
    fn validates_configured_python_env_var() {
        let fallback = PythonInvocation {
            program: PathBuf::from("python3"),
            prefix_args: &[],
        };

        // Blank PYTHON falls back to probing candidates.
        let selected = resolve_python_with(
            Some(OsString::from("   ")),
            vec![fallback.clone()],
            |_candidate| {
                Ok(PythonVersion {
                    major: 3,
                    minor: 13,
                })
            },
        )
        .expect("blank PYTHON should fall back to candidates");
        assert_eq!(selected, fallback);

        // Explicit Python 3 is accepted without probing candidates.
        let configured = resolve_python_with(
            Some(OsString::from("/opt/python3.13/bin/python")),
            Vec::new(),
            |candidate| {
                assert_eq!(
                    candidate.program,
                    PathBuf::from("/opt/python3.13/bin/python")
                );
                Ok(PythonVersion {
                    major: 3,
                    minor: 13,
                })
            },
        )
        .expect("configured Python 3 should succeed");
        assert_eq!(
            configured,
            PythonInvocation {
                program: PathBuf::from("/opt/python3.13/bin/python"),
                prefix_args: &[],
            }
        );

        // Explicit Python 2 fails immediately instead of falling back.
        let error = resolve_python_with(
            Some(OsString::from("/usr/bin/python2")),
            vec![fallback],
            |candidate| {
                assert_eq!(candidate.program, PathBuf::from("/usr/bin/python2"));
                Ok(PythonVersion { major: 2, minor: 7 })
            },
        )
        .expect_err("configured Python 2 must be rejected");
        assert!(error.to_string().contains("Python 3 is required"));
    }

    #[test]
    fn reports_rejected_python_candidates_when_none_work() {
        let stub = PythonInvocation {
            program: PathBuf::from("python3"),
            prefix_args: &[],
        };
        let error = resolve_python_with(None, vec![stub], |_| bail!("os error 1920"))
            .expect_err("all candidates failing must return an error");
        let message = error.to_string();
        assert!(message.contains("python3"));
        assert!(message.contains("os error 1920"));
    }

    #[test]
    fn python_candidates_skips_empty_path_segments() {
        let real_dir = PathBuf::from(if cfg!(windows) {
            r"C:\Tools\Python"
        } else {
            "/usr/local/bin"
        });
        let expected_name = if cfg!(windows) {
            "python3.exe"
        } else {
            "python3"
        };
        let path = std::env::join_paths([PathBuf::new(), real_dir.clone(), PathBuf::new()])
            .expect("join PATH with empty segments");

        let mut probed = Vec::new();
        let candidates = python_candidates_in_path(Some(&path), |candidate| {
            probed.push(candidate.to_path_buf());
            candidate.parent() == Some(real_dir.as_path())
                && candidate.file_name().and_then(|name| name.to_str()) == Some(expected_name)
        });

        assert!(!probed.is_empty());
        assert!(
            probed
                .iter()
                .all(|candidate| candidate.parent() == Some(real_dir.as_path())),
            "empty PATH segments must never probe relative/CWD paths: {probed:?}"
        );
        assert!(
            candidates
                .iter()
                .any(|candidate| candidate.program == real_dir.join(expected_name))
        );
    }
}
