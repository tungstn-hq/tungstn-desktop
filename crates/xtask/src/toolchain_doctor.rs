use std::{
    path::Path,
    process::{Command, Output},
};

#[cfg(target_os = "macos")]
use std::{fs, io::Write, process::Stdio};

use anyhow::{Context, Result, bail};

pub(crate) fn run(workspace_root: &Path) -> Result<()> {
    println!("Toolchain diagnostics");
    println!("  rustc: {}", command_version("rustc", &["--version"])?);
    println!("  cargo: {}", command_version("cargo", &["--version"])?);
    println!("  node: {}", command_version("node", &["--version"])?);
    println!("  pnpm: {}", command_version("pnpm", &["--version"])?);
    println!(
        "  cargo-shear: {}",
        optional_command_version("cargo", &["shear", "--version"])
    );
    println!(
        "  cargo-hack: {}",
        optional_command_version("cargo", &["hack", "--version"])
    );
    println!(
        "  cargo-llvm-cov: {}",
        optional_command_version("cargo", &["llvm-cov", "--version"])
    );

    check_native_toolchain(workspace_root)
}

pub(crate) fn check_native_toolchain(workspace_root: &Path) -> Result<()> {
    #[cfg(target_os = "macos")]
    check_macos_toolchain(workspace_root)?;

    #[cfg(not(target_os = "macos"))]
    let _ = workspace_root;

    Ok(())
}

fn command_version(program: &str, args: &[&str]) -> Result<String> {
    let output = Command::new(program)
        .args(args)
        .output()
        .with_context(|| format!("failed to run {program}"))?;
    successful_stdout(program, output)
}

fn optional_command_version(program: &str, args: &[&str]) -> String {
    command_version(program, args).unwrap_or_else(|_| "not installed (optional)".to_owned())
}

fn successful_stdout(program: &str, output: Output) -> Result<String> {
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        bail!("{program} exited with {}: {}", output.status, stderr.trim());
    }

    let stdout = String::from_utf8(output.stdout)
        .with_context(|| format!("{program} output was not UTF-8"))?;
    Ok(stdout.trim().replace('\n', " | "))
}

#[cfg(target_os = "macos")]
fn check_macos_toolchain(workspace_root: &Path) -> Result<()> {
    let expected_xcode = expected_xcode_version(workspace_root)?;
    let developer_dir = command_version("xcode-select", &["-p"])
        .unwrap_or_else(|error| format!("unavailable ({error:#})"));
    let sdk = command_version("xcrun", &["--sdk", "macosx", "--show-sdk-path"])
        .unwrap_or_else(|error| format!("unavailable ({error:#})"));
    let compiler = command_version("xcrun", &["--sdk", "macosx", "--find", "clang++"])
        .unwrap_or_else(|error| format!("unavailable ({error:#})"));
    let xcode_output = Command::new("xcodebuild").arg("-version").output();
    let xcode_version = xcode_output
        .ok()
        .and_then(|output| output.status.success().then_some(output.stdout))
        .and_then(|stdout| String::from_utf8(stdout).ok())
        .and_then(|stdout| parse_xcode_version(&stdout).map(str::to_owned));

    if let Err(error) = compile_libcxx_smoke_test() {
        bail!(
            "macOS native toolchain preflight failed.\n\
             The selected compiler cannot compile a C++ standard-library header.\n\
             Active developer directory: {developer_dir}\n\
             Compiler: {compiler}\n\
             SDK: {sdk}\n\
             Expected Xcode: {expected_xcode}\n\
             Compiler error: {error:#}\n\n\
             Select the supported Xcode installation with:\n\
               sudo xcode-select --switch /Applications/Xcode.app/Contents/Developer\n\
             Or override it for one command with:\n\
               DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer cargo build"
        );
    }

    match xcode_version {
        Some(active_xcode) if active_xcode == expected_xcode => println!(
            "  macOS: Xcode {active_xcode}; developer directory {developer_dir}; SDK {sdk}; libc++ OK"
        ),
        Some(active_xcode) => {
            println!(
                "  macOS: Xcode {active_xcode}; developer directory {developer_dir}; SDK {sdk}; libc++ OK"
            );
            eprintln!(
                "warning: CI uses Xcode {expected_xcode} from .xcode-version; local Xcode {active_xcode} \
                 passed the native compiler preflight"
            );
        }
        None => {
            println!(
                "  macOS: Command Line Tools; developer directory {developer_dir}; SDK {sdk}; libc++ OK"
            );
            eprintln!(
                "warning: CI and release packaging use Xcode {expected_xcode}; the selected Command Line \
                 Tools passed the native compiler preflight"
            );
        }
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn expected_xcode_version(workspace_root: &Path) -> Result<String> {
    let version_file = workspace_root.join(".xcode-version");
    let version = fs::read_to_string(&version_file)
        .with_context(|| format!("failed to read {}", version_file.display()))?;
    let version = version.trim();
    if version.is_empty() {
        bail!("{} must contain an Xcode version", version_file.display());
    }
    Ok(version.to_owned())
}

#[cfg(target_os = "macos")]
fn compile_libcxx_smoke_test() -> Result<()> {
    let mut child = Command::new("xcrun")
        .args([
            "--sdk",
            "macosx",
            "clang++",
            "-x",
            "c++",
            "-std=c++17",
            "-fsyntax-only",
            "-",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .context("failed to start xcrun clang++")?;

    child
        .stdin
        .take()
        .context("failed to open clang++ stdin")?
        .write_all(b"#include <algorithm>\n#include <vector>\nint main() { std::vector<int> values; std::sort(values.begin(), values.end()); }\n")
        .context("failed to write the C++ smoke test")?;

    let output = child
        .wait_with_output()
        .context("failed to wait for xcrun clang++")?;
    if output.status.success() {
        return Ok(());
    }

    let stderr = String::from_utf8_lossy(&output.stderr);
    bail!("clang++ exited with {}: {}", output.status, stderr.trim())
}

#[cfg(target_os = "macos")]
fn parse_xcode_version(output: &str) -> Option<&str> {
    output
        .lines()
        .find_map(|line| line.trim().strip_prefix("Xcode "))
}

#[cfg(test)]
mod tests {
    #[cfg(target_os = "macos")]
    use super::parse_xcode_version;

    #[cfg(target_os = "macos")]
    #[test]
    fn parses_xcodebuild_version() {
        assert_eq!(
            parse_xcode_version("Xcode 26.2\nBuild version 17C52\n"),
            Some("26.2")
        );
        assert_eq!(parse_xcode_version("xcode-select: error\n"), None);
    }
}
