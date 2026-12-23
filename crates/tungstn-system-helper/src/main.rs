use std::io::{self, BufRead, Write};
use std::sync::{Arc, Mutex, mpsc};
use std::thread;
use std::time::Duration;

use anyhow::Context;
use serde::{Deserialize, Serialize};
use tungstn_shortcuts::matcher::{
    NativeShortcutEvent, NativeShortcutMatcher, NativeShortcutRegistration,
};

#[cfg(target_os = "linux")]
mod linux_xinput2;
mod recording;
#[cfg(windows)]
mod windows_update;
mod windows_update_policy;

use recording::{
    RecordingState, begin_recording, complete_modifier_recording, complete_recording,
    expire_recording_if_needed, recording_timeout, set_modifier_candidate,
};

const PRIMARY_MOUSE_BUTTON: u16 = 0;

#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum HelperOutput {
    Ready,
    Error { message: String },
    Matched { event: NativeShortcutEvent },
    RecordResult { id: u64, shortcut: Option<String> },
}

#[derive(Debug, Deserialize)]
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

fn main() {
    if let Err(error) = run() {
        let _ = emit_startup_error(&format!("{error:#}"));
        std::process::exit(1);
    }
}

fn run() -> anyhow::Result<()> {
    #[cfg(windows)]
    if std::env::args_os().len() > 1 || windows_update::is_direct_uninstaller()? {
        return windows_update::run();
    }
    let (output_tx, output_rx) = mpsc::channel::<HelperOutput>();
    let writer = thread::Builder::new()
        .name("tungstn-system-helper-writer".to_owned())
        .spawn(move || write_outputs(output_rx))
        .context("failed to spawn helper output writer")?;

    let pressed_modifiers = Arc::new(Mutex::new(Vec::<String>::new()));
    let recording = Arc::new(Mutex::new(None::<RecordingState>));

    let matcher = Arc::new(Mutex::new(NativeShortcutMatcher::default()));
    let backend = start_backend({
        let matcher = Arc::clone(&matcher);
        let output_tx = output_tx.clone();
        let pressed_modifiers = Arc::clone(&pressed_modifiers);
        let recording = Arc::clone(&recording);
        move |event| {
            handle_backend_event(event, &pressed_modifiers, &recording, &matcher, &output_tx)
        }
    })?;

    output_tx
        .send(HelperOutput::Ready)
        .context("helper output writer stopped before ready message")?;

    let (command_tx, command_rx) = mpsc::channel::<HelperCommand>();
    let _stdin_reader = thread::Builder::new()
        .name("tungstn-system-helper-stdin".to_owned())
        .spawn(move || read_commands(command_tx))
        .context("failed to spawn helper stdin reader")?;

    let result = command_loop(command_rx, recording, matcher, output_tx, backend);

    let _ = writer.join();
    result
}

fn command_loop(
    command_rx: mpsc::Receiver<HelperCommand>,
    recording: Arc<Mutex<Option<RecordingState>>>,
    matcher: Arc<Mutex<NativeShortcutMatcher>>,
    output_tx: mpsc::Sender<HelperOutput>,
    backend: BackendHandle,
) -> anyhow::Result<()> {
    let mut backend = Some(backend);

    loop {
        if let Some(result) = backend.as_mut().and_then(BackendHandle::try_finished) {
            result.context("native shortcut backend stopped with an error")?;
            anyhow::bail!("native shortcut backend stopped unexpectedly");
        }

        if expire_recording_if_needed(&recording, &output_tx) {
            continue;
        }

        let wait = recording_timeout(&recording).unwrap_or(Duration::from_millis(250));
        match command_rx.recv_timeout(wait) {
            Ok(HelperCommand::Bind { registrations }) => {
                *matcher.lock().expect("shortcut matcher poisoned") =
                    NativeShortcutMatcher::new(registrations);
            }
            Ok(HelperCommand::Shutdown) => {
                if let Some(backend) = backend.take() {
                    backend.stop();
                }
                break;
            }
            Ok(HelperCommand::Record { id, timeout_ms }) => {
                let timeout = Duration::from_millis(timeout_ms.clamp(1, 5_000));
                begin_recording(&recording, &output_tx, id, timeout);
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                if let Some(backend) = backend.take() {
                    backend.stop();
                }
                break;
            }
        }
    }

    Ok(())
}

fn read_commands(command_tx: mpsc::Sender<HelperCommand>) {
    let stdin = io::stdin();
    for line in stdin.lock().lines() {
        let Ok(line) = line else {
            break;
        };
        if line.trim().is_empty() {
            continue;
        }
        match serde_json::from_str::<HelperCommand>(&line) {
            Ok(command) => {
                if command_tx.send(command).is_err() {
                    break;
                }
            }
            Err(error) => {
                eprintln!("[system-helper] ignoring invalid command: {error}");
            }
        }
    }
    let _ = command_tx.send(HelperCommand::Shutdown);
}

fn write_outputs(output_rx: mpsc::Receiver<HelperOutput>) {
    let stdout = io::stdout();
    let mut stdout = stdout.lock();
    for output in output_rx {
        if serde_json::to_writer(&mut stdout, &output).is_err() {
            break;
        }
        if writeln!(stdout).is_err() {
            break;
        }
        if stdout.flush().is_err() {
            break;
        }
    }
}

fn emit_startup_error(message: &str) -> anyhow::Result<()> {
    let mut stdout = io::stdout().lock();
    serde_json::to_writer(
        &mut stdout,
        &HelperOutput::Error {
            message: message.to_owned(),
        },
    )?;
    writeln!(stdout)?;
    stdout.flush()?;
    Ok(())
}

fn handle_backend_event(
    event: RawShortcutEvent,
    pressed_modifiers: &Arc<Mutex<Vec<String>>>,
    recording: &Arc<Mutex<Option<RecordingState>>>,
    matcher: &Mutex<NativeShortcutMatcher>,
    output_tx: &mpsc::Sender<HelperOutput>,
) {
    let matches = match event {
        RawShortcutEvent::Key { key, pressed } => {
            if let Some(modifier) = modifier_name(&key) {
                if pressed {
                    update_pressed_modifier(pressed_modifiers, &key, true);
                    set_modifier_candidate(
                        recording,
                        only_pressed_modifier(pressed_modifiers, modifier).then_some(modifier),
                    );
                } else {
                    if only_pressed_modifier(pressed_modifiers, modifier) {
                        complete_modifier_recording(recording, output_tx, modifier);
                    }
                    update_pressed_modifier(pressed_modifiers, &key, false);
                }
            } else if pressed {
                complete_recording(
                    recording,
                    output_tx,
                    format!("{}{}", modifier_trigger_prefix(pressed_modifiers), key),
                );
            }
            matcher
                .lock()
                .expect("shortcut matcher poisoned")
                .key_event(key, pressed)
        }
        RawShortcutEvent::MouseButton { button, pressed } => {
            if pressed && let Some(button_name) = recordable_mouse_button_name(button) {
                complete_recording(
                    recording,
                    output_tx,
                    format!(
                        "{}{}",
                        modifier_trigger_prefix(pressed_modifiers),
                        button_name
                    ),
                );
            }
            matcher
                .lock()
                .expect("shortcut matcher poisoned")
                .mouse_button_event(button, pressed)
        }
    };
    for event in matches {
        let _ = output_tx.send(HelperOutput::Matched { event });
    }
}

fn only_pressed_modifier(pressed_modifiers: &Arc<Mutex<Vec<String>>>, modifier: &str) -> bool {
    let modifiers = pressed_modifiers
        .lock()
        .expect("pressed modifier state poisoned");
    modifiers.len() == 1 && modifiers[0] == modifier
}

fn update_pressed_modifier(pressed_modifiers: &Arc<Mutex<Vec<String>>>, key: &str, pressed: bool) {
    let Some(modifier) = modifier_name(key) else {
        return;
    };
    let mut modifiers = pressed_modifiers
        .lock()
        .expect("pressed modifier state poisoned");
    if pressed {
        if !modifiers.iter().any(|active| active == modifier) {
            modifiers.push(modifier.to_owned());
        }
    } else {
        modifiers.retain(|active| active != modifier);
    }
}

fn modifier_name(key: &str) -> Option<&'static str> {
    match key {
        "Meta" => Some("Meta"),
        "Control" => Some("Control"),
        "Alt" => Some("Alt"),
        "Shift" => Some("Shift"),
        _ => None,
    }
}

#[cfg(target_os = "macos")]
fn modifier_order() -> [&'static str; 4] {
    ["Meta", "Control", "Alt", "Shift"]
}

#[cfg(target_os = "windows")]
fn modifier_order() -> [&'static str; 4] {
    ["Control", "Alt", "Shift", "Meta"]
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn modifier_order() -> [&'static str; 4] {
    ["Control", "Alt", "Shift", "Meta"]
}

fn modifier_trigger_prefix(pressed_modifiers: &Arc<Mutex<Vec<String>>>) -> String {
    let modifiers = pressed_modifiers
        .lock()
        .expect("pressed modifier state poisoned");
    modifier_order()
        .into_iter()
        .filter(|modifier| modifiers.iter().any(|active| active == modifier))
        .map(|modifier| format!("<{modifier}>"))
        .collect::<Vec<_>>()
        .join("")
}

fn mouse_button_name(button: u16) -> String {
    match button {
        0 => "MouseLeft".to_owned(),
        1 => "MouseRight".to_owned(),
        2 => "MouseMiddle".to_owned(),
        3 => "MouseBack".to_owned(),
        4 => "MouseForward".to_owned(),
        _ => format!("MouseButton{button}"),
    }
}

fn recordable_mouse_button_name(button: u16) -> Option<String> {
    (button != PRIMARY_MOUSE_BUTTON).then(|| mouse_button_name(button))
}

#[derive(Debug)]
enum RawShortcutEvent {
    Key { key: String, pressed: bool },
    MouseButton { button: u16, pressed: bool },
}

struct BackendHandle {
    stop: Option<Box<dyn FnOnce() + Send>>,
    finished_rx: mpsc::Receiver<anyhow::Result<()>>,
}

impl BackendHandle {
    #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
    fn new(
        stop: impl FnOnce() + Send + 'static,
        finished_rx: mpsc::Receiver<anyhow::Result<()>>,
    ) -> Self {
        Self {
            stop: Some(Box::new(stop)),
            finished_rx,
        }
    }

    fn stop(mut self) {
        if let Some(stop) = self.stop.take() {
            stop();
        }
        let _ = self.finished_rx.recv_timeout(Duration::from_secs(2));
    }

    fn try_finished(&mut self) -> Option<anyhow::Result<()>> {
        match self.finished_rx.try_recv() {
            Ok(result) => Some(result),
            Err(mpsc::TryRecvError::Empty) => None,
            Err(mpsc::TryRecvError::Disconnected) => Some(Ok(())),
        }
    }
}

#[cfg(target_os = "linux")]
fn start_backend(
    callback: impl FnMut(RawShortcutEvent) + Send + 'static,
) -> anyhow::Result<BackendHandle> {
    linux_xinput2::start(callback)
}

#[cfg(target_os = "macos")]
fn start_backend(
    mut callback: impl FnMut(RawShortcutEvent) + Send + 'static,
) -> anyhow::Result<BackendHandle> {
    use tungstn_global_shortcuts_macos::MacosEventTapEvent;

    let handle = tungstn_global_shortcuts_macos::start(move |event| match event {
        MacosEventTapEvent::Key { key, pressed } => {
            callback(RawShortcutEvent::Key { key, pressed })
        }
        MacosEventTapEvent::MouseButton { button, pressed } => {
            callback(RawShortcutEvent::MouseButton { button, pressed })
        }
    })?;
    let (stop, finished_rx) = handle.into_parts();
    let (finished_tx, finished_std_rx) = mpsc::channel();
    thread::Builder::new()
        .name("tungstn-system-helper-backend-finished".to_owned())
        .spawn(move || {
            let result = finished_rx
                .blocking_recv()
                .unwrap_or_else(|_| anyhow::Ok(()));
            let _ = finished_tx.send(result);
        })
        .context("failed to spawn backend monitor")?;
    Ok(BackendHandle::new(stop, finished_std_rx))
}

#[cfg(target_os = "windows")]
fn start_backend(
    mut callback: impl FnMut(RawShortcutEvent) + Send + 'static,
) -> anyhow::Result<BackendHandle> {
    use tungstn_global_shortcuts_windows::{WindowsRawInputEvent, WindowsRawInputOptions};

    let handle = tungstn_global_shortcuts_windows::start_with_options(
        move |event| match event {
            WindowsRawInputEvent::Key { key, pressed } => {
                callback(RawShortcutEvent::Key { key, pressed })
            }
            WindowsRawInputEvent::MouseButton { button, pressed } => {
                callback(RawShortcutEvent::MouseButton { button, pressed })
            }
        },
        WindowsRawInputOptions {
            keyboard: true,
            mouse: true,
        },
    )?;
    let (stop, finished_rx) = handle.into_parts();
    let (finished_tx, finished_std_rx) = mpsc::channel();
    thread::Builder::new()
        .name("tungstn-system-helper-backend-finished".to_owned())
        .spawn(move || {
            let result = finished_rx
                .blocking_recv()
                .unwrap_or_else(|_| anyhow::Ok(()));
            let _ = finished_tx.send(result);
        })
        .context("failed to spawn backend monitor")?;
    Ok(BackendHandle::new(stop, finished_std_rx))
}

#[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
fn start_backend(
    _callback: impl FnMut(RawShortcutEvent) + Send + 'static,
) -> anyhow::Result<BackendHandle> {
    anyhow::bail!("Tungstn System Helper is not available on this platform")
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex, mpsc};
    use std::time::Duration;

    use super::{
        HelperOutput, RawShortcutEvent, RecordingState, begin_recording, handle_backend_event,
        recordable_mouse_button_name,
    };

    #[test]
    fn primary_mouse_button_is_not_recordable() {
        assert_eq!(recordable_mouse_button_name(0), None);
    }

    #[test]
    fn only_registered_chords_cross_the_helper_pipe() {
        use tungstn_shortcuts::matcher::{
            NativeInput, NativeModifier, NativeShortcutMatcher, NativeShortcutRegistration,
            NativeTrigger, ShortcutBehavior,
        };
        let binding = NativeShortcutRegistration {
            command_id: "voice.toggleMute".into(),
            trigger: NativeTrigger {
                modifiers: [NativeModifier::Control].into_iter().collect(),
                input: NativeInput::Key("M".into()),
                description: "Ctrl+M".into(),
            },
            behavior: ShortcutBehavior::Instant,
        };
        let matcher = Mutex::new(NativeShortcutMatcher::new(vec![binding]));
        let modifiers = Arc::new(Mutex::new(Vec::new()));
        let recording = Arc::new(Mutex::new(None));
        let (output, received) = mpsc::channel();
        for (key, pressed) in [
            ("A", true),
            ("A", false),
            ("M", true),
            ("M", false),
            ("Control", true),
            ("M", true),
            ("M", false),
            ("Control", false),
        ] {
            handle_backend_event(
                RawShortcutEvent::Key {
                    key: key.into(),
                    pressed,
                },
                &modifiers,
                &recording,
                &matcher,
                &output,
            );
        }
        assert!(
            matches!(received.try_recv(), Ok(HelperOutput::Matched { event })
            if event.command_id == "voice.toggleMute")
        );
        assert!(received.try_recv().is_err());
    }

    #[test]
    fn non_primary_mouse_buttons_are_recordable() {
        assert_eq!(
            recordable_mouse_button_name(3).as_deref(),
            Some("MouseBack")
        );
    }

    #[test]
    fn single_modifier_is_recorded_on_release() {
        let matcher = Mutex::new(super::NativeShortcutMatcher::default());
        let pressed_modifiers = Arc::new(Mutex::new(Vec::new()));
        let recording = Arc::new(Mutex::new(None::<RecordingState>));
        let (output_tx, output_rx) = mpsc::channel();
        begin_recording(&recording, &output_tx, 7, Duration::from_secs(5));

        handle_backend_event(
            RawShortcutEvent::Key {
                key: "Control".to_owned(),
                pressed: true,
            },
            &pressed_modifiers,
            &recording,
            &matcher,
            &output_tx,
        );
        assert!(matches!(
            output_rx.try_recv(),
            Err(mpsc::TryRecvError::Empty)
        ));

        handle_backend_event(
            RawShortcutEvent::Key {
                key: "Control".to_owned(),
                pressed: false,
            },
            &pressed_modifiers,
            &recording,
            &matcher,
            &output_tx,
        );
        match output_rx.recv_timeout(Duration::from_secs(1)) {
            Ok(HelperOutput::RecordResult { id, shortcut }) => {
                assert_eq!(id, 7);
                assert_eq!(shortcut.as_deref(), Some("Control"));
            }
            output => panic!("modifier release did not complete recording: {output:?}"),
        }
    }

    #[test]
    fn modifier_chord_is_not_recorded_as_a_single_modifier() {
        let matcher = Mutex::new(super::NativeShortcutMatcher::default());
        let pressed_modifiers = Arc::new(Mutex::new(Vec::new()));
        let recording = Arc::new(Mutex::new(None::<RecordingState>));
        let (output_tx, output_rx) = mpsc::channel();
        begin_recording(&recording, &output_tx, 8, Duration::from_secs(5));

        for (key, pressed) in [
            ("Control", true),
            ("Shift", true),
            ("Shift", false),
            ("Control", false),
        ] {
            handle_backend_event(
                RawShortcutEvent::Key {
                    key: key.to_owned(),
                    pressed,
                },
                &pressed_modifiers,
                &recording,
                &matcher,
                &output_tx,
            );
        }

        let outputs = output_rx.try_iter().collect::<Vec<_>>();
        assert!(
            outputs
                .iter()
                .all(|output| !matches!(output, HelperOutput::RecordResult { .. }))
        );
    }
}
