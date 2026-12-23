use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc as std_mpsc;
use std::thread;
use std::time::{Duration, Instant};

use anyhow::{Context, anyhow};
use serde::{Deserialize, Serialize};
use tokio::sync::{mpsc, oneshot};
use tungstn_shortcuts::matcher::{NativeShortcutEvent, NativeShortcutRegistration};

use super::{
    NativeShortcutRecordRequest,
    native::{NativeShortcutBackendHandle, NativeShortcutRuntime},
};

const HELPER_STOP_TIMEOUT: Duration = Duration::from_secs(2);

#[cfg(test)]
mod shortcut_helper_tests;

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum HelperMessage {
    Ready,
    Error { message: String },
    Matched { event: NativeShortcutEvent },
    RecordResult { id: u64, shortcut: Option<String> },
}

#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum HelperCommand {
    Bind {
        registrations: Vec<NativeShortcutRegistration>,
    },
    Shutdown,
    Record {
        id: u64,
        timeout_ms: u64,
    },
}

enum SupervisorEvent {
    HelperMessage(HelperMessage),
    HelperReadFailed(anyhow::Error),
    RecordRequest(NativeShortcutRecordRequest),
    Stop,
}

pub(super) fn start(
    backend_name: &'static str,
    runtime: NativeShortcutRuntime,
    record_rx: mpsc::Receiver<NativeShortcutRecordRequest>,
) -> anyhow::Result<NativeShortcutBackendHandle> {
    let helper_path = helper_binary_path().context("failed to resolve system helper path")?;
    let mut command = Command::new(&helper_path);
    tungstn_core::worker_environment::configure(
        &mut command,
        tungstn_core::worker_environment::WorkerRole::Shortcuts,
    );
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .with_context(|| format!("failed to start system helper at {}", helper_path.display()))?;

    let mut stdin = child
        .stdin
        .take()
        .context("system helper stdin was not piped")?;
    let stdout = child
        .stdout
        .take()
        .context("system helper stdout was not piped")?;
    let mut stdout = BufReader::new(stdout);

    match read_helper_message(&mut stdout).context("system helper did not report readiness")? {
        HelperMessage::Ready => {}
        HelperMessage::Error { message } => {
            let _ = child.wait();
            anyhow::bail!("{message}");
        }
        message => {
            let _ = child.kill();
            let _ = child.wait();
            anyhow::bail!("system helper reported unexpected startup message: {message:?}");
        }
    }

    if let Err(error) = write_helper_command(
        &mut stdin,
        &HelperCommand::Bind {
            registrations: runtime.registrations.clone(),
        },
    ) {
        let _ = terminate_helper_after_protocol_error(&mut child);
        return Err(error);
    }

    let (event_tx, event_rx) = std_mpsc::channel::<SupervisorEvent>();
    spawn_helper_reader(stdout, event_tx.clone())?;
    spawn_record_request_reader(record_rx, event_tx.clone())?;

    let (finished_tx, finished_rx) = oneshot::channel::<anyhow::Result<()>>();
    thread::Builder::new()
        .name("tungstn-system-helper-supervisor".to_owned())
        .spawn(move || {
            let result = run_supervisor(backend_name, runtime, child, stdin, event_rx);
            let _ = finished_tx.send(result);
        })
        .context("failed to spawn system helper supervisor")?;

    Ok(NativeShortcutBackendHandle::new(
        move || {
            let _ = event_tx.send(SupervisorEvent::Stop);
        },
        finished_rx,
    ))
}

fn spawn_helper_reader(
    stdout: BufReader<std::process::ChildStdout>,
    event_tx: std_mpsc::Sender<SupervisorEvent>,
) -> anyhow::Result<()> {
    thread::Builder::new()
        .name("tungstn-system-helper-reader".to_owned())
        .spawn(move || {
            for line in stdout.lines() {
                let line = match line {
                    Ok(line) => line,
                    Err(error) => {
                        let _ = event_tx.send(SupervisorEvent::HelperReadFailed(error.into()));
                        return;
                    }
                };
                if line.trim().is_empty() {
                    continue;
                }
                match serde_json::from_str::<HelperMessage>(&line) {
                    Ok(message) => {
                        if event_tx
                            .send(SupervisorEvent::HelperMessage(message))
                            .is_err()
                        {
                            return;
                        }
                    }
                    Err(error) => {
                        let _ = event_tx.send(SupervisorEvent::HelperReadFailed(error.into()));
                        return;
                    }
                }
            }
            let _ = event_tx.send(SupervisorEvent::HelperReadFailed(anyhow!(
                "system helper stdout closed"
            )));
        })
        .context("failed to spawn system helper reader")?;
    Ok(())
}

fn spawn_record_request_reader(
    mut record_rx: mpsc::Receiver<NativeShortcutRecordRequest>,
    event_tx: std_mpsc::Sender<SupervisorEvent>,
) -> anyhow::Result<()> {
    thread::Builder::new()
        .name("tungstn-system-helper-record-requests".to_owned())
        .spawn(move || {
            while let Some(reply_tx) = record_rx.blocking_recv() {
                if event_tx
                    .send(SupervisorEvent::RecordRequest(reply_tx))
                    .is_err()
                {
                    break;
                }
            }
        })
        .context("failed to spawn system helper record request reader")?;
    Ok(())
}

fn run_supervisor(
    backend_name: &'static str,
    runtime: NativeShortcutRuntime,
    mut child: Child,
    mut stdin: ChildStdin,
    event_rx: std_mpsc::Receiver<SupervisorEvent>,
) -> anyhow::Result<()> {
    let mut next_record_id = 1_u64;
    let mut pending_records = HashMap::<u64, NativeShortcutRecordRequest>::new();
    let mut stopping_since = None::<Instant>;

    loop {
        if let Some(status) = child.try_wait().context("failed to poll system helper")? {
            finish_pending_records(
                &mut pending_records,
                Err(anyhow!("{backend_name} helper stopped")),
            );
            if stopping_since.is_some() && status.success() {
                return Ok(());
            }
            anyhow::bail!("{backend_name} helper exited with status {status}");
        }

        if stopping_since.is_some_and(|started| started.elapsed() >= HELPER_STOP_TIMEOUT) {
            let _ = child.kill();
            let _ = child.wait();
            finish_pending_records(
                &mut pending_records,
                Err(anyhow!("{backend_name} helper stopped")),
            );
            return Ok(());
        }

        match event_rx.recv_timeout(Duration::from_millis(100)) {
            Ok(SupervisorEvent::HelperMessage(message)) => match message {
                HelperMessage::Ready => {}
                HelperMessage::Error { message } => {
                    finish_pending_records(&mut pending_records, Err(anyhow!(message.clone())));
                    let exit = terminate_helper_after_protocol_error(&mut child);
                    anyhow::bail!("{backend_name} helper error: {message}{exit}");
                }
                HelperMessage::Matched { event } => runtime.matched(event),
                HelperMessage::RecordResult { id, shortcut } => {
                    if let Some(reply_tx) = pending_records.remove(&id) {
                        let _ = reply_tx.send(Ok(shortcut));
                    }
                }
            },
            Ok(SupervisorEvent::HelperReadFailed(error)) => {
                if stopping_since.is_some() {
                    continue;
                }
                finish_pending_records(&mut pending_records, Err(anyhow!("{error}")));
                let exit = terminate_helper_after_protocol_error(&mut child);
                anyhow::bail!("{backend_name} helper read failed: {error}{exit}");
            }
            Ok(SupervisorEvent::RecordRequest(reply_tx)) => {
                if stopping_since.is_some() {
                    let _ = reply_tx.send(Err(anyhow!("{backend_name} helper stopped")));
                    continue;
                }
                let id = next_record_id;
                next_record_id = next_record_id.saturating_add(1);
                if let Err(error) = write_helper_command(
                    &mut stdin,
                    &HelperCommand::Record {
                        id,
                        timeout_ms: 5_000,
                    },
                ) {
                    let _ = reply_tx.send(Err(error));
                    continue;
                }
                pending_records.insert(id, reply_tx);
            }
            Ok(SupervisorEvent::Stop) => {
                begin_helper_shutdown(
                    backend_name,
                    &mut stdin,
                    &mut pending_records,
                    &mut stopping_since,
                );
            }
            Err(std_mpsc::RecvTimeoutError::Timeout) => {}
            Err(std_mpsc::RecvTimeoutError::Disconnected) => {
                begin_helper_shutdown(
                    backend_name,
                    &mut stdin,
                    &mut pending_records,
                    &mut stopping_since,
                );
            }
        }
    }
}

fn begin_helper_shutdown(
    backend_name: &str,
    stdin: &mut ChildStdin,
    pending_records: &mut HashMap<u64, NativeShortcutRecordRequest>,
    stopping_since: &mut Option<Instant>,
) {
    if stopping_since.is_some() {
        return;
    }

    let _ = write_helper_command(stdin, &HelperCommand::Shutdown);
    *stopping_since = Some(Instant::now());
    finish_pending_records(
        pending_records,
        Err(anyhow!("{backend_name} helper stopped")),
    );
}

fn terminate_helper_after_protocol_error(child: &mut Child) -> String {
    match child.try_wait() {
        Ok(Some(status)) => format!("; helper exited with status {status}"),
        Ok(None) => {
            let _ = child.kill();
            match child.wait() {
                Ok(status) => format!("; helper was killed and exited with status {status}"),
                Err(error) => format!("; failed to reap helper after killing it: {error}"),
            }
        }
        Err(error) => format!("; failed to poll helper exit status: {error}"),
    }
}

fn read_helper_message(
    stdout: &mut BufReader<std::process::ChildStdout>,
) -> anyhow::Result<HelperMessage> {
    let mut line = String::new();
    let bytes = stdout.read_line(&mut line)?;
    if bytes == 0 {
        anyhow::bail!("system helper exited before writing a startup message");
    }
    serde_json::from_str(line.trim()).context("system helper wrote invalid startup JSON")
}

fn write_helper_command(stdin: &mut ChildStdin, command: &HelperCommand) -> anyhow::Result<()> {
    serde_json::to_writer(&mut *stdin, command)?;
    writeln!(stdin)?;
    stdin.flush()?;
    Ok(())
}

fn finish_pending_records(
    pending_records: &mut HashMap<u64, NativeShortcutRecordRequest>,
    result: anyhow::Result<Option<String>>,
) {
    for (_, reply_tx) in pending_records.drain() {
        let _ = reply_tx.send(match &result {
            Ok(shortcut) => Ok(shortcut.clone()),
            Err(error) => Err(anyhow!("{error}")),
        });
    }
}

fn helper_binary_path() -> anyhow::Result<PathBuf> {
    let current_exe = std::env::current_exe().context("failed to locate current executable")?;
    let mut candidates = Vec::<PathBuf>::new();

    #[cfg(target_os = "macos")]
    if let Some(bundle_parent) = macos_app_bundle_parent(&current_exe) {
        let preferred_bundles = if cfg!(debug_assertions) {
            ["Tungstn System Helper Dev.app", "Tungstn System Helper.app"]
        } else {
            ["Tungstn System Helper.app", "Tungstn System Helper Dev.app"]
        };
        for bundle in preferred_bundles {
            candidates.push(
                bundle_parent
                    .join(bundle)
                    .join("Contents")
                    .join("MacOS")
                    .join(helper_binary_name()),
            );
        }
        candidates.push(bundle_parent.join(helper_binary_name()));
    }

    if let Some(parent) = current_exe.parent() {
        candidates.push(parent.join(helper_binary_name()));
    }

    for candidate in &candidates {
        if candidate.is_file() {
            return Ok(candidate.clone());
        }
    }

    anyhow::bail!(
        "system helper binary was not found; checked {}",
        candidates
            .iter()
            .map(|path| path.display().to_string())
            .collect::<Vec<_>>()
            .join(", ")
    )
}

fn helper_binary_name() -> &'static str {
    #[cfg(target_os = "windows")]
    {
        "tungstn-system-helper.exe"
    }
    #[cfg(not(target_os = "windows"))]
    {
        "tungstn-system-helper"
    }
}

#[cfg(target_os = "macos")]
fn macos_app_bundle_parent(current_exe: &std::path::Path) -> Option<PathBuf> {
    let macos_dir = current_exe.parent()?;
    if macos_dir.file_name()?.to_string_lossy() != "MacOS" {
        return None;
    }
    let contents_dir = macos_dir.parent()?;
    if contents_dir.file_name()?.to_string_lossy() != "Contents" {
        return None;
    }
    let app_dir = contents_dir.parent()?;
    app_dir.parent().map(std::path::Path::to_path_buf)
}
