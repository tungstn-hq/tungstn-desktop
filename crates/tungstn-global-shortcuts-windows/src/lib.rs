#[cfg(target_os = "windows")]
mod imp {
    // Local Win32 FFI shims mirror SDK type names such as HWND and RAWINPUT.
    #![allow(
        clippy::upper_case_acronyms,
        reason = "Win32 ABI type aliases retain the names used by the Windows SDK"
    )]
    #![allow(
        non_snake_case,
        reason = "Win32 FFI structure fields must match the Windows SDK ABI declarations"
    )]
    #![allow(
        unsafe_code,
        reason = "Win32 calls, callbacks, and raw input decoding are isolated in this Windows adapter"
    )]

    use std::cell::RefCell;
    use std::ffi::c_void;
    use std::mem::{MaybeUninit, size_of};
    use std::ptr::{null, null_mut};
    use std::sync::{Arc, Mutex, mpsc};
    use std::thread;
    use std::time::Duration;

    use anyhow::Context;
    use tokio::sync::oneshot;
    pub use tungstn_shortcuts::key::normalize_windows_key as parse_windows_key;

    #[derive(Debug, Clone, PartialEq, Eq)]
    pub enum WindowsRawInputEvent {
        Key { key: String, pressed: bool },
        MouseButton { button: u16, pressed: bool },
    }

    type EventCallback = Box<dyn FnMut(WindowsRawInputEvent) + Send>;

    thread_local! {
        static EVENT_CALLBACK: RefCell<Option<EventCallback>> = RefCell::new(None);
        static MOUSE_RECORDER_TX: RefCell<Option<mpsc::Sender<Option<String>>>> = const { RefCell::new(None) };
    }

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub struct WindowsRawInputOptions {
        pub keyboard: bool,
        pub mouse: bool,
    }

    impl Default for WindowsRawInputOptions {
        fn default() -> Self {
            Self {
                keyboard: true,
                mouse: true,
            }
        }
    }

    pub struct WindowsRawInputHandle {
        stop: Option<Box<dyn FnOnce() + Send>>,
        finished_rx: oneshot::Receiver<anyhow::Result<()>>,
    }

    impl WindowsRawInputHandle {
        pub fn into_parts(
            self,
        ) -> (
            Box<dyn FnOnce() + Send>,
            oneshot::Receiver<anyhow::Result<()>>,
        ) {
            let Self { stop, finished_rx } = self;
            (
                stop.expect("Windows Raw Input stop handle should be present"),
                finished_rx,
            )
        }
    }

    struct WindowControl {
        hwnd: HWND,
    }

    pub fn start(
        callback: impl FnMut(WindowsRawInputEvent) + Send + 'static,
    ) -> anyhow::Result<WindowsRawInputHandle> {
        start_with_options(callback, WindowsRawInputOptions::default())
    }

    pub fn start_with_options(
        callback: impl FnMut(WindowsRawInputEvent) + Send + 'static,
        options: WindowsRawInputOptions,
    ) -> anyhow::Result<WindowsRawInputHandle> {
        let (control_tx, control_rx) = mpsc::channel();
        let finished_rx = spawn_backend_thread("tungstn-windows-raw-input", move |finished_tx| {
            let result = run_message_loop(callback, control_tx, options);
            let _ = finished_tx.send(result);
        });
        let control = control_rx
            .recv()
            .context("Windows Raw Input thread exited before creating its message window")?;
        Ok(WindowsRawInputHandle {
            // SAFETY: `hwnd` was created by this backend's message-loop thread. Posting a
            // pointer-free close message is valid while it exists and safely fails if it closed.
            stop: Some(Box::new(move || unsafe {
                let _ = PostMessageW(control.hwnd, WM_CLOSE, 0, 0);
            })),
            finished_rx,
        })
    }

    pub fn record_next_mouse_button(timeout: Duration) -> anyhow::Result<Option<String>> {
        let (ready_tx, ready_rx) = mpsc::channel();
        let (result_tx, result_rx) = mpsc::channel();
        thread::Builder::new()
            .name("tungstn-windows-mouse-recorder".to_owned())
            .spawn(move || run_mouse_recorder(timeout, ready_tx, result_tx))
            .expect("native global shortcut recorder thread should spawn");

        match ready_rx.recv().context("mouse recorder failed to start")? {
            Ok(()) => {}
            Err(error) => anyhow::bail!(error),
        }
        result_rx
            .recv()
            .context("mouse recorder stopped before reporting a result")
    }

    pub fn record_next_shortcut(timeout: Duration) -> anyhow::Result<Option<String>> {
        let pressed_modifiers = Arc::new(Mutex::new(Vec::<String>::new()));
        let (result_tx, result_rx) = mpsc::channel();
        let result_tx = Arc::new(Mutex::new(Some(result_tx)));
        let handle = start_with_options(
            {
                let pressed_modifiers = Arc::clone(&pressed_modifiers);
                let result_tx = Arc::clone(&result_tx);
                move |event| match event {
                    WindowsRawInputEvent::Key { key, pressed } => {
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
                    WindowsRawInputEvent::MouseButton { button, pressed } => {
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
            },
            WindowsRawInputOptions {
                keyboard: true,
                mouse: true,
            },
        )?;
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
            .expect("Windows shortcut recorder modifier state poisoned");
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
            .expect("Windows shortcut recorder modifier state poisoned");
        ["Control", "Alt", "Shift", "Meta"]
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
            .expect("Windows shortcut recorder result channel poisoned")
            .take()
        else {
            return;
        };
        let _ = tx.send(shortcut);
    }

    fn run_mouse_recorder(
        timeout: Duration,
        ready_tx: mpsc::Sender<Result<(), String>>,
        result_tx: mpsc::Sender<Option<String>>,
    ) {
        MOUSE_RECORDER_TX.with(|slot| {
            *slot.borrow_mut() = Some(result_tx.clone());
        });

        // SAFETY: `mouse_recorder_proc` has the required hook ABI and static lifetime. A null
        // module and zero thread id are the documented process-wide low-level mouse-hook form.
        let hook = unsafe { SetWindowsHookExW(WH_MOUSE_LL, Some(mouse_recorder_proc), 0, 0) };
        if hook == 0 {
            // SAFETY: This immediately follows the failed Win32 call on the same thread.
            let error = unsafe { GetLastError() };
            let _ = ready_tx.send(Err(format!(
                "SetWindowsHookExW(WH_MOUSE_LL) failed with Windows error {error}"
            )));
            MOUSE_RECORDER_TX.with(|slot| {
                *slot.borrow_mut() = None;
            });
            return;
        }

        // SAFETY: A null HWND requests a timer owned by this thread, with WM_TIMER delivery.
        let timer = unsafe {
            SetTimer(
                0,
                0,
                timeout.as_millis().clamp(1, i32::MAX as u128) as u32,
                None,
            )
        };
        if timer == 0 {
            let _ = ready_tx.send(Err("Failed to start mouse recorder timer".into()));
        } else {
            let _ = ready_tx.send(Ok(()));

            wait_for_mouse_recorder(timer);
        }
        // SAFETY: `hook` is the non-null handle returned by `SetWindowsHookExW` above and this is
        // the recorder's single unhook operation.
        let _ = unsafe { UnhookWindowsHookEx(hook) };
        MOUSE_RECORDER_TX.with(|slot| {
            *slot.borrow_mut() = None;
        });
        let _ = result_tx.send(None);
    }

    fn wait_for_mouse_recorder(timer: usize) {
        // SAFETY: Every field in the Win32 MSG representation is an integer, handle, or POINT
        // for which the all-zero bit pattern is valid; GetMessageW initializes it before use.
        let mut message = unsafe { MaybeUninit::<MSG>::zeroed().assume_init() };
        loop {
            // SAFETY: `message` is valid writable MSG storage and the null window/filter values
            // request messages for the current recorder thread.
            let result = unsafe { GetMessageW(&mut message, 0, 0, 0) };
            if result <= 0 || (message.message == WM_TIMER && message.wParam == timer) {
                break;
            }
            // SAFETY: A positive `GetMessageW` result initialized `message` for translation.
            let _ = unsafe { TranslateMessage(&message) };
            // SAFETY: A positive `GetMessageW` result initialized `message` for dispatch.
            let _ = unsafe { DispatchMessageW(&message) };
        }

        // SAFETY: Cancel the exact timer allocated on this thread.
        unsafe {
            KillTimer(0, timer);
        }
    }

    // SAFETY: Windows invokes this only as the low-level mouse hook registered above. For
    // non-negative hook codes it supplies a callback-scoped MSLLHOOKSTRUCT through `lparam`.
    unsafe extern "system" fn mouse_recorder_proc(
        code: i32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        if code >= 0
            // SAFETY: The low-level mouse-hook contract guarantees that `lparam` points to an
            // MSLLHOOKSTRUCT for this callback when `code` is non-negative.
            && let Some(button) = unsafe { recorded_mouse_button(wparam as u32, lparam) }
        {
            MOUSE_RECORDER_TX.with(|slot| {
                if let Some(tx) = slot.borrow_mut().take() {
                    let _ = tx.send(Some(button));
                    // SAFETY: This callback runs on the recorder thread; WM_QUIT has no pointer
                    // payload and terminates that thread's message loop.
                    unsafe { PostQuitMessage(0) };
                }
            });
        }
        // SAFETY: The hook parameters are forwarded unchanged as required by the Win32 hook
        // contract; a null hook handle is explicitly permitted for low-level hooks.
        unsafe { CallNextHookEx(0, code, wparam, lparam) }
    }

    // SAFETY: `lparam` must point to an MSLLHOOKSTRUCT supplied for the current low-level mouse
    // hook callback and remain valid for this call.
    unsafe fn recorded_mouse_button(message: u32, lparam: LPARAM) -> Option<String> {
        // SAFETY: The function's caller upholds the MSLLHOOKSTRUCT pointer precondition.
        let hook = unsafe { &*(lparam as *const MSLLHOOKSTRUCT) };
        let button = match message {
            WM_MBUTTONDOWN => "MouseMiddle",
            WM_XBUTTONDOWN => match high_word(hook.mouseData) {
                XBUTTON1 => "MouseBack",
                XBUTTON2 => "MouseForward",
                _ => return None,
            },
            _ => return None,
        };
        Some(format!("{}{}", current_modifier_trigger_prefix(), button))
    }

    fn high_word(value: u32) -> u16 {
        ((value >> 16) & 0xffff) as u16
    }

    fn current_modifier_trigger_prefix() -> String {
        let mut prefix = String::new();
        if virtual_key_is_down(VK_CONTROL) {
            prefix.push_str("<Control>");
        }
        if virtual_key_is_down(VK_MENU) {
            prefix.push_str("<Alt>");
        }
        if virtual_key_is_down(VK_SHIFT) {
            prefix.push_str("<Shift>");
        }
        if virtual_key_is_down(VK_LWIN) || virtual_key_is_down(VK_RWIN) {
            prefix.push_str("<Meta>");
        }
        prefix
    }

    fn virtual_key_is_down(vkey: i32) -> bool {
        // SAFETY: `GetAsyncKeyState` accepts any virtual-key code and does not dereference or
        // retain Rust-owned memory.
        unsafe { GetAsyncKeyState(vkey) < 0 }
    }

    fn run_message_loop(
        callback: impl FnMut(WindowsRawInputEvent) + Send + 'static,
        control_tx: mpsc::Sender<WindowControl>,
        options: WindowsRawInputOptions,
    ) -> anyhow::Result<()> {
        EVENT_CALLBACK.with(|slot| {
            *slot.borrow_mut() = Some(Box::new(callback));
        });
        let result = run_message_loop_inner(control_tx, options);
        EVENT_CALLBACK.with(|slot| {
            *slot.borrow_mut() = None;
        });
        result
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

    fn run_message_loop_inner(
        control_tx: mpsc::Sender<WindowControl>,
        options: WindowsRawInputOptions,
    ) -> anyhow::Result<()> {
        if !options.keyboard && !options.mouse {
            anyhow::bail!("at least one Windows Raw Input device type must be enabled");
        }

        // SAFETY: A null module name is the documented way to obtain the current process module;
        // the call takes no Rust-owned output pointer.
        let hinstance = unsafe { GetModuleHandleW(null()) };
        let class_name = wide_null("TungstnRawInputWindow");
        let window_class = WNDCLASSW {
            style: 0,
            lpfnWndProc: Some(window_proc),
            cbClsExtra: 0,
            cbWndExtra: 0,
            hInstance: hinstance,
            hIcon: 0,
            hCursor: 0,
            hbrBackground: 0,
            lpszMenuName: null(),
            lpszClassName: class_name.as_ptr(),
        };
        // SAFETY: `window_class` has the Win32 ABI, its callback has the required system ABI,
        // and both UTF-16 class-name pointers remain valid for the duration of the call.
        if unsafe { RegisterClassW(&window_class) } == 0 {
            // SAFETY: This immediately follows the failed registration call on the same thread.
            let error = unsafe { GetLastError() };
            if error != ERROR_CLASS_ALREADY_EXISTS {
                anyhow::bail!("RegisterClassW failed with Windows error {error}");
            }
        }

        // SAFETY: The registered class name is NUL-terminated and live for the call; the module,
        // HWND_MESSAGE parent, callback, and null optional handles match the Win32 contract.
        let hwnd = unsafe {
            CreateWindowExW(
                0,
                class_name.as_ptr(),
                class_name.as_ptr(),
                0,
                0,
                0,
                0,
                0,
                HWND_MESSAGE,
                0,
                hinstance,
                null_mut(),
            )
        };
        if hwnd == 0 {
            // SAFETY: This immediately follows the failed window-creation call on the same thread.
            let error = unsafe { GetLastError() };
            anyhow::bail!("CreateWindowExW failed with Windows error {error}");
        }

        let mut devices = Vec::new();
        if options.mouse {
            devices.push(RAWINPUTDEVICE {
                usUsagePage: HID_USAGE_PAGE_GENERIC,
                usUsage: HID_USAGE_GENERIC_MOUSE,
                dwFlags: RIDEV_INPUTSINK,
                hwndTarget: hwnd,
            });
        }
        if options.keyboard {
            devices.push(RAWINPUTDEVICE {
                usUsagePage: HID_USAGE_PAGE_GENERIC,
                usUsage: HID_USAGE_GENERIC_KEYBOARD,
                dwFlags: RIDEV_INPUTSINK,
                hwndTarget: hwnd,
            });
        }

        // SAFETY: `devices` is contiguous C-compatible storage with the supplied exact count and
        // element size, and every `hwndTarget` is the live message-only window created above.
        if unsafe {
            RegisterRawInputDevices(
                devices.as_ptr(),
                devices.len() as u32,
                size_of::<RAWINPUTDEVICE>() as u32,
            )
        } == 0
        {
            // SAFETY: This immediately follows the failed raw-input registration on this thread.
            let error = unsafe { GetLastError() };
            // SAFETY: `hwnd` is a live window created by this thread and has not been destroyed.
            let _ = unsafe { DestroyWindow(hwnd) };
            anyhow::bail!("RegisterRawInputDevices failed with Windows error {error}");
        }

        let _ = control_tx.send(WindowControl { hwnd });

        // SAFETY: Every field in the Win32 MSG representation is an integer, handle, or POINT
        // for which the all-zero bit pattern is valid; GetMessageW initializes it before use.
        let mut message = unsafe { MaybeUninit::<MSG>::zeroed().assume_init() };
        loop {
            // SAFETY: `message` is valid writable MSG storage and the null window/filter values
            // request messages for this backend thread.
            let result = unsafe { GetMessageW(&mut message, 0, 0, 0) };
            if result <= 0 {
                break;
            }
            // SAFETY: A positive `GetMessageW` result initialized `message` for translation.
            let _ = unsafe { TranslateMessage(&message) };
            // SAFETY: A positive `GetMessageW` result initialized `message` for dispatch.
            let _ = unsafe { DispatchMessageW(&message) };
        }
        Ok(())
    }

    // SAFETY: Windows invokes this only as the window procedure registered in `WNDCLASSW`, with
    // a valid callback-scoped HWND/message tuple. Message-specific pointer payloads are consumed
    // only in their documented branches.
    unsafe extern "system" fn window_proc(
        hwnd: HWND,
        message: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        match message {
            WM_INPUT => {
                handle_raw_input(lparam as HRAWINPUT);
                0
            }
            WM_CLOSE => {
                // SAFETY: `hwnd` is the live window supplied by Windows to its owning thread's
                // window procedure; this branch performs its single explicit destruction.
                let _ = unsafe { DestroyWindow(hwnd) };
                0
            }
            WM_DESTROY => {
                // SAFETY: The window procedure runs on the message-loop thread and WM_QUIT has no
                // pointer payload.
                unsafe { PostQuitMessage(0) };
                0
            }
            // SAFETY: Unhandled parameters are forwarded unchanged to the system default window
            // procedure, as required by the Win32 window-procedure contract.
            _ => unsafe { DefWindowProcW(hwnd, message, wparam, lparam) },
        }
    }

    fn handle_raw_input(raw_input: HRAWINPUT) {
        let mut size = 0;
        let header_size = size_of::<RAWINPUTHEADER>() as u32;
        // SAFETY: `raw_input` comes from the current WM_INPUT message; a null data pointer is the
        // documented size-query form, and `size` is valid writable output storage.
        if unsafe { GetRawInputData(raw_input, RID_INPUT, null_mut(), &mut size, header_size) }
            == u32::MAX
        {
            return;
        }
        #[repr(align(8))]
        struct InputBuffer([u8; size_of::<RAWINPUT>()]);
        let mut buffer = InputBuffer([0; size_of::<RAWINPUT>()]);
        if size < header_size || size as usize > buffer.0.len() {
            return;
        }
        // SAFETY: the aligned buffer covers the queried record length. Win32 returns the
        // number of bytes actually copied, which bounds the variant parser below.
        let written = unsafe {
            GetRawInputData(
                raw_input,
                RID_INPUT,
                buffer.0.as_mut_ptr().cast(),
                &mut size,
                header_size,
            )
        };
        let Some(input) = buffer.0.get(..written as usize).and_then(parse_raw_input) else {
            return;
        };
        EVENT_CALLBACK.with(|slot| {
            let mut slot = slot.borrow_mut();
            let Some(callback) = slot.as_mut() else {
                return;
            };
            match input {
                Input::Key { key, flags } => {
                    if let Some(key) = key_name_from_vkey(u32::from(key)) {
                        callback(WindowsRawInputEvent::Key {
                            key,
                            pressed: flags & RI_KEY_BREAK == 0,
                        });
                    }
                }
                Input::Mouse(flags) => handle_mouse_flags(callback, flags),
            }
        });
    }

    #[derive(Debug, PartialEq)]
    enum Input {
        Key { key: u16, flags: u16 },
        Mouse(u16),
    }

    fn parse_raw_input(bytes: &[u8]) -> Option<Input> {
        use std::mem::offset_of;
        let kind = u32::from_ne_bytes(bytes.get(..4)?.try_into().ok()?);
        let declared = u32::from_ne_bytes(bytes.get(4..8)?.try_into().ok()?) as usize;
        let payload = bytes.get(size_of::<RAWINPUTHEADER>()..declared)?;
        let field = |offset: usize| {
            Some(u16::from_ne_bytes(
                payload.get(offset..offset + 2)?.try_into().ok()?,
            ))
        };
        match kind {
            RIM_TYPEKEYBOARD if payload.len() >= size_of::<RAWKEYBOARD>() => Some(Input::Key {
                key: field(offset_of!(RAWKEYBOARD, VKey))?,
                flags: field(offset_of!(RAWKEYBOARD, Flags))?,
            }),
            RIM_TYPEMOUSE if payload.len() >= size_of::<RAWMOUSE>() => {
                Some(Input::Mouse(field(offset_of!(RAWMOUSE, usButtonFlags))?))
            }
            _ => None,
        }
    }

    fn handle_mouse_flags(callback: &mut EventCallback, flags: u16) {
        if flags == 0 {
            return;
        }
        for (flag, button, pressed) in [
            (RI_MOUSE_BUTTON_1_DOWN, 0, true),
            (RI_MOUSE_BUTTON_1_UP, 0, false),
            (RI_MOUSE_BUTTON_2_DOWN, 1, true),
            (RI_MOUSE_BUTTON_2_UP, 1, false),
            (RI_MOUSE_BUTTON_3_DOWN, 2, true),
            (RI_MOUSE_BUTTON_3_UP, 2, false),
            (RI_MOUSE_BUTTON_4_DOWN, 3, true),
            (RI_MOUSE_BUTTON_4_UP, 3, false),
            (RI_MOUSE_BUTTON_5_DOWN, 4, true),
            (RI_MOUSE_BUTTON_5_UP, 4, false),
        ] {
            if flags & flag != 0 {
                callback(WindowsRawInputEvent::MouseButton { button, pressed });
            }
        }
    }

    pub fn parse_windows_mouse_button(button: &str) -> Option<u16> {
        match button {
            "MouseLeft" => Some(0),
            "MouseRight" => Some(1),
            "MouseMiddle" => Some(2),
            "MouseBack" => Some(3),
            "MouseForward" => Some(4),
            _ => button.strip_prefix("MouseButton")?.parse::<u16>().ok(),
        }
    }

    fn key_name_from_vkey(vkey: u32) -> Option<String> {
        let key = match vkey {
            0x08 => "Backspace",
            0x09 => "Tab",
            0x0D => "Enter",
            0x10 | 0xA0 | 0xA1 => "Shift",
            0x11 | 0xA2 | 0xA3 => "Control",
            0x12 | 0xA4 | 0xA5 => "Alt",
            0x1B => "Escape",
            0x20 => "Space",
            0x21 => "PageUp",
            0x22 => "PageDown",
            0x23 => "End",
            0x24 => "Home",
            0x25 => "ArrowLeft",
            0x26 => "ArrowUp",
            0x27 => "ArrowRight",
            0x28 => "ArrowDown",
            0x2E => "Delete",
            0x5B | 0x5C => "Meta",
            0x30..=0x39 | 0x41..=0x5A => return char::from_u32(vkey).map(|key| key.to_string()),
            0x70..=0x87 => return Some(format!("F{}", vkey - 0x6F)),
            _ => return None,
        };
        Some(key.to_owned())
    }

    fn wide_null(value: &str) -> Vec<u16> {
        value.encode_utf16().chain([0]).collect()
    }

    type BOOL = i32;
    type DWORD = u32;
    type HBRUSH = isize;
    type HCURSOR = isize;
    type HHOOK = isize;
    type HICON = isize;
    type HINSTANCE = isize;
    type HMENU = isize;
    type HWND = isize;
    type HRAWINPUT = isize;
    type LPARAM = isize;
    type LRESULT = isize;
    type UINT = u32;
    type WPARAM = usize;

    const HID_USAGE_PAGE_GENERIC: u16 = 0x01;
    const HID_USAGE_GENERIC_MOUSE: u16 = 0x02;
    const HID_USAGE_GENERIC_KEYBOARD: u16 = 0x06;
    const ERROR_CLASS_ALREADY_EXISTS: DWORD = 1410;
    const HWND_MESSAGE: HWND = -3isize;
    const WH_MOUSE_LL: i32 = 14;
    const RID_INPUT: UINT = 0x10000003;
    const RIDEV_INPUTSINK: DWORD = 0x00000100;
    const RI_KEY_BREAK: u16 = 0x0001;
    const RIM_TYPEMOUSE: DWORD = 0;
    const RIM_TYPEKEYBOARD: DWORD = 1;
    const RI_MOUSE_BUTTON_1_DOWN: u16 = 0x0001;
    const RI_MOUSE_BUTTON_1_UP: u16 = 0x0002;
    const RI_MOUSE_BUTTON_2_DOWN: u16 = 0x0004;
    const RI_MOUSE_BUTTON_2_UP: u16 = 0x0008;
    const RI_MOUSE_BUTTON_3_DOWN: u16 = 0x0010;
    const RI_MOUSE_BUTTON_3_UP: u16 = 0x0020;
    const RI_MOUSE_BUTTON_4_DOWN: u16 = 0x0040;
    const RI_MOUSE_BUTTON_4_UP: u16 = 0x0080;
    const RI_MOUSE_BUTTON_5_DOWN: u16 = 0x0100;
    const RI_MOUSE_BUTTON_5_UP: u16 = 0x0200;
    const WM_CLOSE: UINT = 0x0010;
    const WM_DESTROY: UINT = 0x0002;
    const WM_INPUT: UINT = 0x00FF;
    const WM_TIMER: UINT = 0x0113;
    const WM_MBUTTONDOWN: UINT = 0x0207;
    const WM_XBUTTONDOWN: UINT = 0x020B;
    const XBUTTON1: u16 = 0x0001;
    const XBUTTON2: u16 = 0x0002;
    const VK_SHIFT: i32 = 0x10;
    const VK_CONTROL: i32 = 0x11;
    const VK_MENU: i32 = 0x12;
    const VK_LWIN: i32 = 0x5B;
    const VK_RWIN: i32 = 0x5C;

    #[repr(C)]
    struct WNDCLASSW {
        style: UINT,
        lpfnWndProc: Option<unsafe extern "system" fn(HWND, UINT, WPARAM, LPARAM) -> LRESULT>,
        cbClsExtra: i32,
        cbWndExtra: i32,
        hInstance: HINSTANCE,
        hIcon: HICON,
        hCursor: HCURSOR,
        hbrBackground: HBRUSH,
        lpszMenuName: *const u16,
        lpszClassName: *const u16,
    }

    #[repr(C)]
    struct MSG {
        hwnd: HWND,
        message: UINT,
        wParam: WPARAM,
        lParam: LPARAM,
        time: DWORD,
        pt: POINT,
    }

    #[repr(C)]
    struct POINT {
        x: i32,
        y: i32,
    }

    #[repr(C)]
    struct MSLLHOOKSTRUCT {
        pt: POINT,
        mouseData: DWORD,
        flags: DWORD,
        time: DWORD,
        dwExtraInfo: usize,
    }

    #[repr(C)]
    struct RAWINPUTDEVICE {
        usUsagePage: u16,
        usUsage: u16,
        dwFlags: DWORD,
        hwndTarget: HWND,
    }

    #[repr(C)]
    struct RAWINPUTHEADER {
        dwType: DWORD,
        dwSize: DWORD,
        hDevice: isize,
        wParam: WPARAM,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct RAWKEYBOARD {
        MakeCode: u16,
        Flags: u16,
        Reserved: u16,
        VKey: u16,
        Message: UINT,
        ExtraInformation: u32,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct RAWMOUSE {
        usFlags: u16,
        _padding: u16,
        usButtonFlags: u16,
        usButtonData: u16,
        ulRawButtons: u32,
        lLastX: i32,
        lLastY: i32,
        ulExtraInformation: u32,
    }

    #[repr(C)]
    union RAWINPUTDATA {
        mouse: RAWMOUSE,
        keyboard: RAWKEYBOARD,
    }

    #[repr(C)]
    struct RAWINPUT {
        header: RAWINPUTHEADER,
        data: RAWINPUTDATA,
    }

    // SAFETY: These declarations mirror the User32 ABI. Call sites above validate handles,
    // discriminators, buffer sizes, callback ABIs, and pointer lifetimes for each operation.
    #[link(name = "user32")]
    unsafe extern "system" {
        fn RegisterClassW(lpWndClass: *const WNDCLASSW) -> u16;
        fn CreateWindowExW(
            dwExStyle: DWORD,
            lpClassName: *const u16,
            lpWindowName: *const u16,
            dwStyle: DWORD,
            x: i32,
            y: i32,
            nWidth: i32,
            nHeight: i32,
            hWndParent: HWND,
            hMenu: HMENU,
            hInstance: HINSTANCE,
            lpParam: *mut c_void,
        ) -> HWND;
        fn DefWindowProcW(hWnd: HWND, Msg: UINT, wParam: WPARAM, lParam: LPARAM) -> LRESULT;
        fn DestroyWindow(hWnd: HWND) -> BOOL;
        fn DispatchMessageW(lpMsg: *const MSG) -> LRESULT;
        fn GetMessageW(
            lpMsg: *mut MSG,
            hWnd: HWND,
            wMsgFilterMin: UINT,
            wMsgFilterMax: UINT,
        ) -> BOOL;
        fn PostMessageW(hWnd: HWND, Msg: UINT, wParam: WPARAM, lParam: LPARAM) -> BOOL;
        fn PostQuitMessage(nExitCode: i32);
        fn RegisterRawInputDevices(
            pRawInputDevices: *const RAWINPUTDEVICE,
            uiNumDevices: UINT,
            cbSize: UINT,
        ) -> BOOL;
        fn SetWindowsHookExW(
            idHook: i32,
            lpfn: Option<unsafe extern "system" fn(i32, WPARAM, LPARAM) -> LRESULT>,
            hmod: HINSTANCE,
            dwThreadId: DWORD,
        ) -> HHOOK;
        fn CallNextHookEx(hhk: HHOOK, nCode: i32, wParam: WPARAM, lParam: LPARAM) -> LRESULT;
        fn UnhookWindowsHookEx(hhk: HHOOK) -> BOOL;
        fn GetAsyncKeyState(vKey: i32) -> i16;
        fn GetRawInputData(
            hRawInput: HRAWINPUT,
            uiCommand: UINT,
            pData: *mut c_void,
            pcbSize: *mut UINT,
            cbSizeHeader: UINT,
        ) -> UINT;
        fn TranslateMessage(lpMsg: *const MSG) -> BOOL;
        fn SetTimer(
            hwnd: HWND,
            id: usize,
            milliseconds: UINT,
            callback: Option<unsafe extern "system" fn(HWND, UINT, usize, DWORD)>,
        ) -> usize;
        fn KillTimer(hwnd: HWND, id: usize) -> BOOL;
    }

    // SAFETY: These declarations mirror the Kernel32 ABI and accept only null or integer inputs;
    // no returned handle or error value borrows Rust-owned memory.
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetLastError() -> DWORD;
        fn GetModuleHandleW(lpModuleName: *const u16) -> HINSTANCE;
    }

    #[cfg(test)]
    mod tests {
        use std::time::Duration;

        use tokio::sync::oneshot;

        use super::{WindowsRawInputOptions, parse_windows_key, start, start_with_options};

        #[test]
        fn early_recorder_exit_cancels_its_timer_on_the_owner_thread() {
            use super::*;
            // SAFETY: All timer and message-queue calls stay on this test thread.
            unsafe {
                let timer = SetTimer(0, 0, 60_000, None);
                assert_ne!(timer, 0);
                PostQuitMessage(0);
                wait_for_mouse_recorder(timer);
                assert_eq!(KillTimer(0, timer), 0, "timer already retired");
            }
        }

        #[test]
        fn parses_only_complete_discriminated_raw_input_records() {
            use super::*;
            let header = size_of::<RAWINPUTHEADER>();
            for (kind, variant, expected) in [
                (
                    RIM_TYPEKEYBOARD,
                    size_of::<RAWKEYBOARD>(),
                    Input::Key { key: 0, flags: 0 },
                ),
                (RIM_TYPEMOUSE, size_of::<RAWMOUSE>(), Input::Mouse(0)),
            ] {
                let len = header + variant;
                let mut record = vec![0; len];
                record[..4].copy_from_slice(&kind.to_ne_bytes());
                record[4..8].copy_from_slice(&(len as u32).to_ne_bytes());
                assert_eq!(parse_raw_input(&record), Some(expected));
                for end in 0..len {
                    assert_eq!(parse_raw_input(&record[..end]), None);
                }
                record[4..8].copy_from_slice(&((len - 1) as u32).to_ne_bytes());
                assert_eq!(parse_raw_input(&record), None);
            }
        }

        #[test]
        fn parses_portal_arrow_aliases() {
            assert_eq!(parse_windows_key("Up").as_deref(), Some("ArrowUp"));
            assert_eq!(parse_windows_key("Down").as_deref(), Some("ArrowDown"));
            assert_eq!(parse_windows_key("Left").as_deref(), Some("ArrowLeft"));
            assert_eq!(parse_windows_key("Right").as_deref(), Some("ArrowRight"));
        }

        #[test]
        fn raw_input_backend_can_restart() {
            let first = start(|_| {}).expect("first raw input backend should start");
            stop_backend(first);

            let second = start(|_| {}).expect("second raw input backend should start");
            stop_backend(second);
        }

        #[test]
        fn raw_input_backend_can_start_keyboard_only() {
            let handle = start_with_options(
                |_| {},
                WindowsRawInputOptions {
                    keyboard: true,
                    mouse: false,
                },
            )
            .expect("keyboard-only raw input backend should start");
            stop_backend(handle);
        }

        fn stop_backend(handle: super::WindowsRawInputHandle) {
            let (stop, finished_rx) = handle.into_parts();
            stop();
            wait_for_finished(finished_rx);
        }

        fn wait_for_finished(mut finished_rx: oneshot::Receiver<anyhow::Result<()>>) {
            let started = std::time::Instant::now();
            loop {
                match finished_rx.try_recv() {
                    Ok(result) => {
                        result.expect("raw input backend should stop cleanly");
                        return;
                    }
                    Err(oneshot::error::TryRecvError::Empty) => {
                        assert!(
                            started.elapsed() < Duration::from_secs(2),
                            "raw input backend did not stop within 2 seconds"
                        );
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    Err(oneshot::error::TryRecvError::Closed) => {
                        panic!("raw input backend finished channel closed");
                    }
                }
            }
        }
    }
}

#[cfg(target_os = "windows")]
pub use imp::{
    WindowsRawInputEvent, WindowsRawInputHandle, WindowsRawInputOptions, parse_windows_key,
    parse_windows_mouse_button, record_next_mouse_button, record_next_shortcut, start,
    start_with_options,
};
