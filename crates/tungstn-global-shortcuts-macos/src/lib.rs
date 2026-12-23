use tungstn_shortcuts::key::normalize_macos_key;

#[cfg(target_os = "macos")]
mod imp {
    #![allow(
        unsafe_code,
        reason = "CoreGraphics callbacks and CoreFoundation retained raw handles are isolated in this macOS adapter"
    )]

    use std::ffi::c_void;
    use std::panic::{AssertUnwindSafe, catch_unwind};
    use std::ptr::NonNull;
    use std::sync::{Arc, Mutex, mpsc};
    use std::thread;
    use std::time::Duration;

    use anyhow::Context;
    use objc2_core_foundation::{
        CFMachPort, CFRunLoop, CFRunLoopMode, kCFRunLoopCommonModes, kCFRunLoopDefaultMode,
    };
    use objc2_core_graphics::{
        CGEvent, CGEventField, CGEventFlags, CGEventMask, CGEventTapLocation, CGEventTapOptions,
        CGEventTapPlacement, CGEventTapProxy, CGEventType, CGPreflightListenEventAccess,
        CGRequestListenEventAccess,
    };
    use tokio::sync::oneshot;

    use super::normalize_macos_key;

    #[derive(Debug, Clone, PartialEq, Eq)]
    pub enum MacosEventTapEvent {
        Key { key: String, pressed: bool },
        MouseButton { button: u16, pressed: bool },
    }

    type EventCallback = Box<dyn FnMut(MacosEventTapEvent) + Send>;

    pub struct MacosEventTapHandle {
        stop: Option<Box<dyn FnOnce() + Send>>,
        finished_rx: Option<oneshot::Receiver<anyhow::Result<()>>>,
    }

    impl MacosEventTapHandle {
        pub fn into_parts(
            mut self,
        ) -> (
            Box<dyn FnOnce() + Send>,
            oneshot::Receiver<anyhow::Result<()>>,
        ) {
            (
                self.stop.take().expect("stop handle"),
                self.finished_rx.take().expect("completion receiver"),
            )
        }
    }

    impl Drop for MacosEventTapHandle {
        fn drop(&mut self) {
            if let Some(stop) = self.stop.take() {
                stop();
            }
        }
    }

    pub fn start(
        callback: impl FnMut(MacosEventTapEvent) + Send + 'static,
    ) -> anyhow::Result<MacosEventTapHandle> {
        let had_input_monitoring = CGPreflightListenEventAccess();
        let has_input_monitoring = had_input_monitoring || CGRequestListenEventAccess();
        tracing::debug!(
            had_input_monitoring,
            has_input_monitoring,
            "macOS global shortcuts permission state"
        );

        if !has_input_monitoring {
            tracing::warn!(
                "macOS Input Monitoring permission is not granted; enable it for Tungstn Desktop Shortcuts, then restart the app"
            );
            anyhow::bail!(
                "Input Monitoring permission is required for global shortcuts; enable Tungstn Desktop Shortcuts in System Settings > Privacy & Security > Input Monitoring, then restart the app"
            );
        }

        let (control_tx, control_rx) = mpsc::channel();
        let (stop, worker_stop) = mpsc::channel();
        let finished_rx = spawn_backend_thread("tungstn-macos-event-tap", move |finished_tx| {
            let result = run_event_tap(callback, control_tx, &worker_stop);
            if let Err(error) = &result {
                tracing::error!(
                    error = %error,
                    "macOS global shortcut backend thread failed"
                );
            }
            let _ = finished_tx.send(result);
        });
        control_rx
            .recv()
            .context("macOS event tap thread exited before creating its run loop")?;
        Ok(MacosEventTapHandle {
            stop: Some(Box::new(move || drop(stop))),
            finished_rx: Some(finished_rx),
        })
    }

    pub fn record_next_shortcut(timeout: Duration) -> anyhow::Result<Option<String>> {
        let pressed_modifiers = Arc::new(Mutex::new(Vec::<String>::new()));
        let (result_tx, result_rx) = mpsc::channel();
        let result_tx = Arc::new(Mutex::new(Some(result_tx)));
        let handle = start({
            let pressed_modifiers = Arc::clone(&pressed_modifiers);
            let result_tx = Arc::clone(&result_tx);
            move |event| match event {
                MacosEventTapEvent::Key { key, pressed } => {
                    if modifier_name(&key).is_some() {
                        update_pressed_modifier(&pressed_modifiers, &key, pressed);
                        return;
                    }
                    if pressed {
                        send_recorded_shortcut(
                            &result_tx,
                            format!("{}{}", modifier_trigger_prefix(&pressed_modifiers), key),
                        );
                    }
                }
                MacosEventTapEvent::MouseButton { button, pressed } => {
                    if pressed {
                        send_recorded_shortcut(
                            &result_tx,
                            format!(
                                "{}{}",
                                modifier_trigger_prefix(&pressed_modifiers),
                                mouse_button_name(button),
                            ),
                        );
                    }
                }
            }
        })?;
        let (stop, _finished_rx) = handle.into_parts();

        let result = match result_rx.recv_timeout(timeout) {
            Ok(result) => Some(result),
            Err(mpsc::RecvTimeoutError::Timeout) => None,
            Err(mpsc::RecvTimeoutError::Disconnected) => None,
        };
        stop();
        Ok(result)
    }

    fn update_pressed_modifier(pressed_modifiers: &Mutex<Vec<String>>, key: &str, pressed: bool) {
        let Some(modifier) = modifier_name(key) else {
            return;
        };
        let mut modifiers = pressed_modifiers
            .lock()
            .expect("macOS shortcut recorder modifier state poisoned");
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

    fn modifier_trigger_prefix(pressed_modifiers: &Mutex<Vec<String>>) -> String {
        let modifiers = pressed_modifiers
            .lock()
            .expect("macOS shortcut recorder modifier state poisoned");
        ["Meta", "Control", "Alt", "Shift"]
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

    fn send_recorded_shortcut(result_tx: &Mutex<Option<mpsc::Sender<String>>>, shortcut: String) {
        let Some(tx) = result_tx
            .lock()
            .expect("macOS shortcut recorder result channel poisoned")
            .take()
        else {
            return;
        };
        let _ = tx.send(shortcut);
    }

    fn spawn_backend_thread(
        name: &'static str,
        f: impl FnOnce(oneshot::Sender<anyhow::Result<()>>) + Send + 'static,
    ) -> oneshot::Receiver<anyhow::Result<()>> {
        let (finished_tx, finished_rx) = oneshot::channel();
        thread::Builder::new()
            .name(name.to_owned())
            .spawn(move || f(finished_tx))
            .expect("native global shortcut backend thread should spawn");
        finished_rx
    }

    fn run_event_tap(
        callback: impl FnMut(MacosEventTapEvent) + Send + 'static,
        control_tx: mpsc::Sender<()>,
        stop: &mpsc::Receiver<()>,
    ) -> anyhow::Result<()> {
        let mut callback: EventCallback = Box::new(callback);
        let mask = event_mask(CGEventType::KeyDown)
            | event_mask(CGEventType::KeyUp)
            | event_mask(CGEventType::FlagsChanged)
            | event_mask(CGEventType::LeftMouseDown)
            | event_mask(CGEventType::LeftMouseUp)
            | event_mask(CGEventType::RightMouseDown)
            | event_mask(CGEventType::RightMouseUp)
            | event_mask(CGEventType::OtherMouseDown)
            | event_mask(CGEventType::OtherMouseUp);

        // SAFETY: The callback has the required C ABI and `user_info` points to the boxed
        // callback kept alive until the run loop is torn down below.
        let tap = unsafe {
            CGEvent::tap_create(
                CGEventTapLocation::HIDEventTap,
                CGEventTapPlacement::HeadInsertEventTap,
                CGEventTapOptions::ListenOnly,
                mask,
                Some(event_tap_callback),
                (&raw mut callback).cast::<c_void>(),
            )
        };
        let tap =
            tap.context("CGEventTapCreate returned null; check Input Monitoring permission")?;

        let run_loop = CFRunLoop::current().context("CFRunLoopGetCurrent returned null")?;
        let source = CFMachPort::new_run_loop_source(None, Some(&tap), 0)
            .context("CFMachPortCreateRunLoopSource returned null")?;
        let common_modes = common_modes().context("kCFRunLoopCommonModes was null")?;

        run_loop.add_source(Some(&source), Some(common_modes));
        CGEvent::tap_enable(&tap, true);

        if control_tx.send(()).is_ok() {
            run_until_stopped(stop);
        }
        CGEvent::tap_enable(&tap, false);
        run_loop.remove_source(Some(&source), Some(common_modes));
        Ok(())
    }

    // SAFETY: This function is registered only as a CoreGraphics event-tap callback.
    // CoreGraphics supplies an event valid for the duration of the call and the `user_info`
    // pointer installed by `run_event_tap` remains live until the tap is removed.
    unsafe extern "C-unwind" fn event_tap_callback(
        _proxy: CGEventTapProxy,
        event_type: CGEventType,
        event: NonNull<CGEvent>,
        user_info: *mut c_void,
    ) -> *mut CGEvent {
        if user_info.is_null() {
            return event.as_ptr();
        }
        // SAFETY: `user_info` is the live `EventCallback` pointer passed to
        // `CGEvent::tap_create`; event-tap callbacks are serialized on this run loop.
        let callback = unsafe { &mut *(user_info.cast::<EventCallback>()) };
        // SAFETY: CoreGraphics guarantees that the non-null event passed to the callback is
        // valid for the duration of this invocation.
        let event_ref = unsafe { event.as_ref() };
        match event_type {
            CGEventType::KeyDown => {
                let keycode = CGEvent::integer_value_field(
                    Some(event_ref),
                    CGEventField::KeyboardEventKeycode,
                ) as u16;
                if let Some(key) = key_name_from_keycode(keycode) {
                    emit_callback(callback, MacosEventTapEvent::Key { key, pressed: true });
                }
            }
            CGEventType::KeyUp => {
                let keycode = CGEvent::integer_value_field(
                    Some(event_ref),
                    CGEventField::KeyboardEventKeycode,
                ) as u16;
                if let Some(key) = key_name_from_keycode(keycode) {
                    emit_callback(
                        callback,
                        MacosEventTapEvent::Key {
                            key,
                            pressed: false,
                        },
                    );
                }
            }
            CGEventType::FlagsChanged => {
                let keycode = CGEvent::integer_value_field(
                    Some(event_ref),
                    CGEventField::KeyboardEventKeycode,
                ) as u16;
                let flags = CGEvent::flags(Some(event_ref));
                if let Some((key, mask)) = modifier_from_keycode(keycode) {
                    emit_callback(
                        callback,
                        MacosEventTapEvent::Key {
                            key: key.to_owned(),
                            pressed: flags.contains(mask),
                        },
                    );
                }
            }
            CGEventType::LeftMouseDown => emit_callback(
                callback,
                MacosEventTapEvent::MouseButton {
                    button: CGEvent::integer_value_field(
                        Some(event_ref),
                        CGEventField::MouseEventButtonNumber,
                    ) as u16,
                    pressed: true,
                },
            ),
            CGEventType::LeftMouseUp => emit_callback(
                callback,
                MacosEventTapEvent::MouseButton {
                    button: CGEvent::integer_value_field(
                        Some(event_ref),
                        CGEventField::MouseEventButtonNumber,
                    ) as u16,
                    pressed: false,
                },
            ),
            CGEventType::RightMouseDown => emit_callback(
                callback,
                MacosEventTapEvent::MouseButton {
                    button: CGEvent::integer_value_field(
                        Some(event_ref),
                        CGEventField::MouseEventButtonNumber,
                    ) as u16,
                    pressed: true,
                },
            ),
            CGEventType::RightMouseUp => emit_callback(
                callback,
                MacosEventTapEvent::MouseButton {
                    button: CGEvent::integer_value_field(
                        Some(event_ref),
                        CGEventField::MouseEventButtonNumber,
                    ) as u16,
                    pressed: false,
                },
            ),
            CGEventType::OtherMouseDown => {
                let button = CGEvent::integer_value_field(
                    Some(event_ref),
                    CGEventField::MouseEventButtonNumber,
                ) as u16;
                emit_callback(
                    callback,
                    MacosEventTapEvent::MouseButton {
                        button,
                        pressed: true,
                    },
                );
            }
            CGEventType::OtherMouseUp => {
                let button = CGEvent::integer_value_field(
                    Some(event_ref),
                    CGEventField::MouseEventButtonNumber,
                ) as u16;
                emit_callback(
                    callback,
                    MacosEventTapEvent::MouseButton {
                        button,
                        pressed: false,
                    },
                );
            }
            _ => {}
        }
        event.as_ptr()
    }

    fn emit_callback(callback: &mut EventCallback, event: MacosEventTapEvent) {
        let result = catch_unwind(AssertUnwindSafe(|| {
            callback(event);
        }));
        if result.is_err() {
            tracing::warn!("macOS event tap callback panicked; event was dropped");
        }
    }

    pub fn parse_macos_key(key: &str) -> Option<String> {
        let normalized = normalize_macos_key(key)?;
        keycode_from_name(&normalized)?;
        Some(normalized)
    }

    pub fn parse_macos_mouse_button(button: &str) -> Option<u16> {
        match button {
            "MouseLeft" => Some(0),
            "MouseRight" => Some(1),
            "MouseMiddle" => Some(2),
            "MouseBack" => Some(3),
            "MouseForward" => Some(4),
            _ => button.strip_prefix("MouseButton")?.parse::<u16>().ok(),
        }
    }

    fn key_name_from_keycode(keycode: u16) -> Option<String> {
        let key = match keycode {
            0 => "A",
            1 => "S",
            2 => "D",
            3 => "F",
            4 => "H",
            5 => "G",
            6 => "Z",
            7 => "X",
            8 => "C",
            9 => "V",
            11 => "B",
            12 => "Q",
            13 => "W",
            14 => "E",
            15 => "R",
            16 => "Y",
            17 => "T",
            18 => "1",
            19 => "2",
            20 => "3",
            21 => "4",
            22 => "6",
            23 => "5",
            25 => "9",
            26 => "7",
            28 => "8",
            29 => "0",
            31 => "O",
            32 => "U",
            34 => "I",
            35 => "P",
            36 => "Enter",
            37 => "L",
            38 => "J",
            40 => "K",
            45 => "N",
            46 => "M",
            48 => "Tab",
            49 => "Space",
            51 => "Backspace",
            53 => "Escape",
            54 | 55 => "Meta",
            56 | 60 => "Shift",
            58 | 61 => "Alt",
            59 | 62 => "Control",
            64 => "F17",
            79 => "F18",
            80 => "F19",
            90 => "F20",
            96 => "F5",
            97 => "F6",
            98 => "F7",
            99 => "F3",
            100 => "F8",
            101 => "F9",
            103 => "F11",
            105 => "F13",
            106 => "F16",
            107 => "F14",
            109 => "F10",
            111 => "F12",
            113 => "F15",
            115 => "Home",
            116 => "PageUp",
            117 => "Delete",
            118 => "F4",
            119 => "End",
            120 => "F2",
            121 => "PageDown",
            122 => "F1",
            123 => "ArrowLeft",
            124 => "ArrowRight",
            125 => "ArrowDown",
            126 => "ArrowUp",
            _ => return None,
        };
        Some(key.to_owned())
    }

    fn keycode_from_name(name: &str) -> Option<u16> {
        (0..=126).find(|keycode| key_name_from_keycode(*keycode).as_deref() == Some(name))
    }

    fn modifier_from_keycode(keycode: u16) -> Option<(&'static str, CGEventFlags)> {
        match keycode {
            54 | 55 => Some(("Meta", CGEventFlags::MaskCommand)),
            56 | 60 => Some(("Shift", CGEventFlags::MaskShift)),
            58 | 61 => Some(("Alt", CGEventFlags::MaskAlternate)),
            59 | 62 => Some(("Control", CGEventFlags::MaskControl)),
            _ => None,
        }
    }

    const fn event_mask(event_type: CGEventType) -> CGEventMask {
        1u64 << event_type.0
    }

    fn common_modes() -> Option<&'static CFRunLoopMode> {
        // SAFETY: This generated CoreFoundation constant is a borrowed process-lifetime value;
        // the wrapper preserves nullability in the returned `Option`.
        unsafe { kCFRunLoopCommonModes }
    }

    fn run_until_stopped(stop: &mpsc::Receiver<()>) {
        // SAFETY: CoreFoundation exports a borrowed, process-lifetime default mode.
        let mode = unsafe { kCFRunLoopDefaultMode };
        while matches!(stop.try_recv(), Err(mpsc::TryRecvError::Empty)) {
            if CFRunLoop::run_in_mode(mode, 0.05, false)
                == objc2_core_foundation::CFRunLoopRunResult::Finished
            {
                break;
            }
        }
    }

    #[cfg(test)]
    mod stop_tests {
        use super::*;

        #[test]
        fn early_stop_and_handle_drop_complete_each_generation() {
            use objc2_core_foundation::{CFAbsoluteTimeGetCurrent, CFRunLoopTimer};
            unsafe extern "C-unwind" fn idle(_: *mut CFRunLoopTimer, _: *mut c_void) {}
            for _ in 0..32 {
                let (stop, worker) = mpsc::channel();
                let (ready_tx, ready_rx) = mpsc::channel();
                let (tx, rx) = mpsc::channel();
                thread::spawn(move || {
                    // Keep the test run loop active without requesting system input access.
                    // SAFETY: default allocator, static callback, and no context data.
                    let timer = unsafe {
                        CFRunLoopTimer::new(
                            None,
                            CFAbsoluteTimeGetCurrent() + 60.0,
                            0.0,
                            0,
                            0,
                            Some(idle),
                            std::ptr::null_mut(),
                        )
                    }
                    .expect("idle timer");
                    let run_loop = CFRunLoop::current().expect("test run loop");
                    run_loop.add_timer(Some(&timer), common_modes());
                    ready_tx.send(()).expect("test owner");
                    run_until_stopped(&worker);
                    timer.invalidate();
                    tx.send(()).expect("stop test receiver");
                });
                ready_rx
                    .recv_timeout(Duration::from_secs(1))
                    .expect("started run loop");
                let handle = MacosEventTapHandle {
                    stop: Some(Box::new(move || drop(stop))),
                    finished_rx: None,
                };
                drop(handle);
                rx.recv_timeout(Duration::from_secs(1))
                    .expect("run loop stopped");
            }
        }
    }
}

#[cfg(target_os = "macos")]
pub use imp::{
    MacosEventTapEvent, MacosEventTapHandle, parse_macos_key, parse_macos_mouse_button,
    record_next_shortcut, start,
};

#[cfg(not(target_os = "macos"))]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MacosEventTapEvent {
    Key { key: String, pressed: bool },
    MouseButton { button: u16, pressed: bool },
}

#[cfg(not(target_os = "macos"))]
pub struct MacosEventTapHandle;

#[cfg(not(target_os = "macos"))]
pub fn start(
    _callback: impl FnMut(MacosEventTapEvent) + Send + 'static,
) -> anyhow::Result<MacosEventTapHandle> {
    anyhow::bail!("macOS Quartz event taps are only available on macOS");
}

#[cfg(not(target_os = "macos"))]
pub fn parse_macos_key(key: &str) -> Option<String> {
    let normalized = normalize_macos_key(key)?;
    keycode_from_name(&normalized)?;
    Some(normalized)
}

#[cfg(not(target_os = "macos"))]
pub fn parse_macos_mouse_button(button: &str) -> Option<u16> {
    match button {
        "MouseLeft" => Some(0),
        "MouseRight" => Some(1),
        "MouseMiddle" => Some(2),
        "MouseBack" => Some(3),
        "MouseForward" => Some(4),
        _ => button.strip_prefix("MouseButton")?.parse::<u16>().ok(),
    }
}

#[cfg(not(target_os = "macos"))]
pub fn record_next_shortcut(_timeout: std::time::Duration) -> anyhow::Result<Option<String>> {
    Ok(None)
}

#[cfg(not(target_os = "macos"))]
fn keycode_from_name(name: &str) -> Option<u16> {
    (0..=126).find(|keycode| key_name_from_keycode(*keycode).as_deref() == Some(name))
}

#[cfg(not(target_os = "macos"))]
fn key_name_from_keycode(keycode: u16) -> Option<String> {
    let key = match keycode {
        0 => "A",
        1 => "S",
        2 => "D",
        3 => "F",
        4 => "H",
        5 => "G",
        6 => "Z",
        7 => "X",
        8 => "C",
        9 => "V",
        11 => "B",
        12 => "Q",
        13 => "W",
        14 => "E",
        15 => "R",
        16 => "Y",
        17 => "T",
        18 => "1",
        19 => "2",
        20 => "3",
        21 => "4",
        22 => "6",
        23 => "5",
        25 => "9",
        26 => "7",
        28 => "8",
        29 => "0",
        31 => "O",
        32 => "U",
        34 => "I",
        35 => "P",
        36 => "Enter",
        37 => "L",
        38 => "J",
        40 => "K",
        45 => "N",
        46 => "M",
        48 => "Tab",
        49 => "Space",
        51 => "Backspace",
        53 => "Escape",
        54 | 55 => "Meta",
        56 | 60 => "Shift",
        58 | 61 => "Alt",
        59 | 62 => "Control",
        64 => "F17",
        79 => "F18",
        80 => "F19",
        90 => "F20",
        96 => "F5",
        97 => "F6",
        98 => "F7",
        99 => "F3",
        100 => "F8",
        101 => "F9",
        103 => "F11",
        105 => "F13",
        106 => "F16",
        107 => "F14",
        109 => "F10",
        111 => "F12",
        113 => "F15",
        115 => "Home",
        116 => "PageUp",
        117 => "Delete",
        118 => "F4",
        119 => "End",
        120 => "F2",
        121 => "PageDown",
        122 => "F1",
        123 => "ArrowLeft",
        124 => "ArrowRight",
        125 => "ArrowDown",
        126 => "ArrowUp",
        _ => return None,
    };
    Some(key.to_owned())
}
