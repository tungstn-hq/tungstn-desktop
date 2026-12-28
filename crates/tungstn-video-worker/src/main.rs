#[cfg(any(target_os = "windows", test))]
use std::ffi::OsString;
use std::process::ExitCode;

mod capture;
mod host;
mod screen_audio;

#[cfg(any(target_os = "windows", test))]
#[derive(Clone, Debug, PartialEq, Eq)]
struct WindowsPreviewCliArgs {
    pipe_path: String,
    owner_pid: u32,
}

#[cfg(any(target_os = "windows", test))]
fn parse_windows_preview_args(
    args: &[OsString],
) -> Result<Option<WindowsPreviewCliArgs>, &'static str> {
    if args.is_empty() {
        return Ok(None);
    }
    let mut pipe_path: Option<String> = None;
    let mut owner_pid: Option<u32> = None;
    let mut index = 0;
    while index < args.len() {
        let flag = args[index]
            .to_str()
            .ok_or("non-UTF-8 argument passed to video worker")?;
        let value = args
            .get(index + 1)
            .and_then(|v| v.to_str())
            .ok_or("missing or non-UTF-8 value for video worker flag")?;
        match flag {
            "--preview-pipe" => {
                if pipe_path.is_some() || value.is_empty() {
                    return Err("duplicate or empty --preview-pipe argument");
                }
                pipe_path = Some(value.to_owned());
            }
            "--preview-owner" => {
                if owner_pid.is_some() {
                    return Err("duplicate --preview-owner argument");
                }
                let pid = value
                    .parse::<u32>()
                    .map_err(|_| "invalid --preview-owner PID")?;
                if pid == 0 {
                    return Err("--preview-owner PID must be non-zero");
                }
                owner_pid = Some(pid);
            }
            _ => return Err("unexpected argument passed to video worker"),
        }
        index += 2;
    }
    match (pipe_path, owner_pid) {
        (Some(pipe_path), Some(owner_pid)) => Ok(Some(WindowsPreviewCliArgs {
            pipe_path,
            owner_pid,
        })),
        _ => Err("--preview-pipe and --preview-owner must both be specified"),
    }
}

#[cfg(target_os = "macos")]
fn main() -> ExitCode {
    init_tracing();
    tungstn_video_macos::run_with_main_runloop(|| {
        let runtime = match tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
        {
            Ok(runtime) => runtime,
            Err(error) => {
                tracing::error!(%error, "failed to create worker Tokio runtime");
                return ExitCode::FAILURE;
            }
        };
        runtime.block_on(run_worker_host())
    })
}

#[cfg(not(target_os = "macos"))]
#[tokio::main]
async fn main() -> ExitCode {
    init_tracing();
    #[cfg(target_os = "windows")]
    {
        let args: Vec<OsString> = std::env::args_os().skip(1).collect();
        if args.len() == 1 && args[0] == std::ffi::OsStr::new("--list-native-sources") {
            // Explicit trusted inventory mode only. Normal worker stdout remains binary protocol.
            return match tungstn_video_windows::sources::enumerate().and_then(|sources| {
                serde_json::to_writer(std::io::stdout(), &sources).map_err(|error| {
                    tungstn_video_windows::WindowsVideoError::Platform(error.to_string())
                })
            }) {
                Ok(()) => ExitCode::SUCCESS,
                Err(error) => {
                    tracing::error!(%error, "native source inventory failed");
                    ExitCode::FAILURE
                }
            };
        }
        let preview_args = match parse_windows_preview_args(&args) {
            Ok(parsed) => parsed,
            Err(reason) => {
                tracing::error!(reason, "invalid Windows video worker CLI arguments");
                return ExitCode::FAILURE;
            }
        };
        return run_windows_worker_host(preview_args).await;
    }
    #[cfg(not(target_os = "windows"))]
    run_worker_host().await
}

#[cfg(target_os = "windows")]
async fn run_windows_worker_host(preview_args: Option<WindowsPreviewCliArgs>) -> ExitCode {
    use tokio::io::AsyncReadExt;
    use tungstn_media_presentation_protocol::{
        PRESENTATION_NONCE_SIZE,
        windows_preview::{PREVIEW_STDIN_MAGIC, PREVIEW_STDIN_PREFIX_LEN},
        windows_transport::Connection,
    };
    use tungstn_video_windows::WindowsLocalPreviewChannel;
    use zeroize::Zeroizing;

    let mut stdin = tokio::io::stdin();
    let local_preview = if let Some(preview_args) = preview_args {
        let mut prefix = Zeroizing::new([0_u8; PREVIEW_STDIN_PREFIX_LEN]);
        if let Err(error) = stdin.read_exact(prefix.as_mut()).await {
            tracing::error!(
                %error,
                "failed to read Windows local preview bootstrap prefix from stdin"
            );
            return ExitCode::FAILURE;
        }
        if &prefix[..PREVIEW_STDIN_MAGIC.len()] != PREVIEW_STDIN_MAGIC {
            tracing::error!("invalid Windows local preview bootstrap magic prefix on stdin");
            return ExitCode::FAILURE;
        }
        let mut preview_nonce = Zeroizing::new([0_u8; PRESENTATION_NONCE_SIZE]);
        preview_nonce.copy_from_slice(&prefix[PREVIEW_STDIN_MAGIC.len()..]);

        match Connection::connect(&preview_args.pipe_path, preview_args.owner_pid) {
            Ok(connection) => {
                tracing::debug!(
                    owner_pid = preview_args.owner_pid,
                    "connected Windows local preview pipe"
                );
                Some(WindowsLocalPreviewChannel::new(connection, preview_nonce))
            }
            Err(error) => {
                tracing::warn!(
                    %error,
                    owner_pid = preview_args.owner_pid,
                    "failed to connect Windows local preview pipe; continuing without native preview"
                );
                None
            }
        }
    } else {
        None
    };

    match host::run_with_local_preview(stdin, tokio::io::stdout(), local_preview).await {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            tracing::error!(%error, "video worker stopped after a fatal host error");
            ExitCode::FAILURE
        }
    }
}

#[cfg(not(target_os = "windows"))]
async fn run_worker_host() -> ExitCode {
    match host::run(tokio::io::stdin(), tokio::io::stdout()).await {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            tracing::error!(%error, "video worker stopped after a fatal host error");
            ExitCode::FAILURE
        }
    }
}

fn init_tracing() {
    let filter = tracing_subscriber::EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info"));
    let _ = tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_writer(std::io::stderr)
        .with_ansi(false)
        .try_init();
}

#[cfg(test)]
mod tests {
    use super::{WindowsPreviewCliArgs, parse_windows_preview_args};
    use std::ffi::OsString;

    fn os_args(items: &[&str]) -> Vec<OsString> {
        items.iter().map(OsString::from).collect()
    }

    #[test]
    fn windows_preview_cli_parser_accepts_empty_and_both_flag_orders() {
        assert_eq!(parse_windows_preview_args(&[]), Ok(None));

        let expected = Some(WindowsPreviewCliArgs {
            pipe_path: r"\\.\pipe\tungstn-present-preview-1".to_owned(),
            owner_pid: 4242,
        });
        assert_eq!(
            parse_windows_preview_args(&os_args(&[
                "--preview-pipe",
                r"\\.\pipe\tungstn-present-preview-1",
                "--preview-owner",
                "4242",
            ])),
            Ok(expected.clone())
        );
        assert_eq!(
            parse_windows_preview_args(&os_args(&[
                "--preview-owner",
                "4242",
                "--preview-pipe",
                r"\\.\pipe\tungstn-present-preview-1",
            ])),
            Ok(expected)
        );
    }

    #[test]
    fn windows_preview_cli_parser_rejects_partial_duplicate_and_malformed_args() {
        for bad in [
            os_args(&["--preview-pipe", r"\\.\pipe\tungstn-present-1"]),
            os_args(&["--preview-owner", "123"]),
            os_args(&["--preview-pipe", "", "--preview-owner", "123"]),
            os_args(&[
                "--preview-pipe",
                r"\\.\pipe\tungstn-present-1",
                "--preview-owner",
                "0",
            ]),
            os_args(&[
                "--preview-pipe",
                r"\\.\pipe\tungstn-present-1",
                "--preview-owner",
                "abc",
            ]),
            os_args(&[
                "--preview-pipe",
                r"\\.\pipe\tungstn-present-1",
                "--preview-pipe",
                r"\\.\pipe\tungstn-present-2",
                "--preview-owner",
                "123",
            ]),
            os_args(&[
                "--preview-pipe",
                r"\\.\pipe\tungstn-present-1",
                "--preview-owner",
                "123",
                "--extra",
            ]),
            os_args(&["--unknown", "value"]),
        ] {
            assert!(
                parse_windows_preview_args(&bad).is_err(),
                "expected CLI parser rejection for {bad:?}"
            );
        }
    }
}
