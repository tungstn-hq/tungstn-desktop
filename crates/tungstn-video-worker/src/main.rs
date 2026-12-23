use std::process::ExitCode;

mod capture;
mod host;
mod screen_audio;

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
    if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--list-native-sources"))
    {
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
    run_worker_host().await
}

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
