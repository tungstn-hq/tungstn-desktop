#![allow(
    unsafe_code,
    reason = "Xlib, XInput2, and libc FFI are isolated in this Linux platform adapter"
)]

use std::ffi::CString;
use std::mem::MaybeUninit;
use std::os::raw::{c_char, c_double, c_int, c_long, c_uchar, c_uint, c_ulong, c_void};
use std::ptr;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicI32, Ordering};
use std::sync::mpsc;
use std::thread;
use std::time::Duration;

use anyhow::Context;

use crate::{BackendHandle, RawShortcutEvent};

const GENERIC_EVENT: c_int = 35;
const SUCCESS: c_int = 0;
const XI_ALL_MASTER_DEVICES: c_int = 1;
const XI_RAW_KEY_PRESS: usize = 13;
const XI_RAW_KEY_RELEASE: usize = 14;
const XI_RAW_BUTTON_PRESS: usize = 15;
const XI_RAW_BUTTON_RELEASE: usize = 16;

const XK_SHIFT_L: c_ulong = 0xffe1;
const XK_SHIFT_R: c_ulong = 0xffe2;
const XK_CONTROL_L: c_ulong = 0xffe3;
const XK_CONTROL_R: c_ulong = 0xffe4;
const XK_META_L: c_ulong = 0xffe7;
const XK_META_R: c_ulong = 0xffe8;
const XK_ALT_L: c_ulong = 0xffe9;
const XK_ALT_R: c_ulong = 0xffea;
const XK_SUPER_L: c_ulong = 0xffeb;
const XK_SUPER_R: c_ulong = 0xffec;

static LAST_X_ERROR_CODE: AtomicI32 = AtomicI32::new(0);
static LAST_X_ERROR_REQUEST: AtomicI32 = AtomicI32::new(0);
static LAST_X_ERROR_MINOR: AtomicI32 = AtomicI32::new(0);

#[repr(C)]
struct Display {
    _private: [u8; 0],
}

type Window = c_ulong;
type Time = c_ulong;

#[repr(C)]
struct XIEventMask {
    deviceid: c_int,
    mask_len: c_int,
    mask: *mut c_uchar,
}

#[repr(C)]
struct XIValuatorState {
    mask_len: c_int,
    mask: *mut c_uchar,
    values: *mut c_double,
}

#[repr(C)]
struct XIRawEvent {
    type_: c_int,
    serial: c_ulong,
    send_event: c_int,
    display: *mut Display,
    extension: c_int,
    evtype: c_int,
    time: Time,
    deviceid: c_int,
    sourceid: c_int,
    detail: c_int,
    flags: c_int,
    valuators: XIValuatorState,
    raw_values: *mut c_double,
}

#[repr(C)]
struct XGenericEventCookie {
    type_: c_int,
    serial: c_ulong,
    send_event: c_int,
    display: *mut Display,
    extension: c_int,
    evtype: c_int,
    cookie: c_uint,
    data: *mut c_void,
}

#[repr(C)]
struct XEvent {
    pad: [c_long; 24],
}

#[repr(C)]
struct XErrorEvent {
    type_: c_int,
    display: *mut Display,
    resourceid: c_ulong,
    serial: c_ulong,
    error_code: c_uchar,
    request_code: c_uchar,
    minor_code: c_uchar,
}

// SAFETY: These declarations mirror the Xlib ABI. Every call site below supplies a live Xlib
// display (where required), correctly sized C-compatible storage, and call-bounded pointers.
#[link(name = "X11")]
unsafe extern "C" {
    fn XInitThreads() -> c_int;
    fn XOpenDisplay(display_name: *const c_char) -> *mut Display;
    fn XCloseDisplay(display: *mut Display) -> c_int;
    fn XDefaultRootWindow(display: *mut Display) -> Window;
    fn XQueryExtension(
        display: *mut Display,
        name: *const c_char,
        major_opcode: *mut c_int,
        first_event: *mut c_int,
        first_error: *mut c_int,
    ) -> c_int;
    fn XPending(display: *mut Display) -> c_int;
    fn XNextEvent(display: *mut Display, event_return: *mut XEvent) -> c_int;
    fn XGetEventData(display: *mut Display, cookie: *mut XGenericEventCookie) -> c_int;
    fn XFreeEventData(display: *mut Display, cookie: *mut XGenericEventCookie);
    fn XSync(display: *mut Display, discard: c_int) -> c_int;
    fn XGetErrorText(
        display: *mut Display,
        code: c_int,
        buffer_return: *mut c_char,
        length: c_int,
    ) -> c_int;
    fn XSetErrorHandler(
        handler: Option<unsafe extern "C" fn(*mut Display, *mut XErrorEvent) -> c_int>,
    ) -> Option<unsafe extern "C" fn(*mut Display, *mut XErrorEvent) -> c_int>;
    fn XkbKeycodeToKeysym(
        display: *mut Display,
        keycode: c_uint,
        group: c_int,
        level: c_int,
    ) -> c_ulong;
    fn XConnectionNumber(display: *mut Display) -> c_int;
}

// SAFETY: These declarations mirror the XInput2 ABI. Calls are made only after XInput2 is
// discovered on a live Xlib display, with C-compatible version and event-mask storage.
#[link(name = "Xi")]
unsafe extern "C" {
    fn XIQueryVersion(
        display: *mut Display,
        major_version: *mut c_int,
        minor_version: *mut c_int,
    ) -> c_int;
    fn XISelectEvents(
        display: *mut Display,
        win: Window,
        masks: *mut XIEventMask,
        num_masks: c_int,
    ) -> c_int;
}

pub(crate) fn start(
    callback: impl FnMut(RawShortcutEvent) + Send + 'static,
) -> anyhow::Result<BackendHandle> {
    if std::env::var_os("DISPLAY").is_none() {
        anyhow::bail!("DISPLAY is not set; XInput2 mouse shortcuts are unavailable");
    }
    // SAFETY: `XInitThreads` takes no pointers and is called before this backend makes any other
    // Xlib call or starts its Xlib worker thread.
    if unsafe { XInitThreads() } == 0 {
        anyhow::bail!("failed to initialize Xlib threading");
    }

    let stop = Arc::new(AtomicBool::new(false));
    let stop_thread = Arc::clone(&stop);
    let (finished_tx, finished_rx) = mpsc::channel();

    thread::Builder::new()
        .name("tungstn-linux-xinput2-shortcuts".to_owned())
        .spawn(move || {
            let result = run_xinput2_loop(stop_thread, callback);
            let _ = finished_tx.send(result);
        })
        .context("failed to spawn Linux XInput2 shortcut backend")?;

    Ok(BackendHandle::new(
        move || stop.store(true, Ordering::Release),
        finished_rx,
    ))
}

fn run_xinput2_loop(
    stop: Arc<AtomicBool>,
    mut callback: impl FnMut(RawShortcutEvent),
) -> anyhow::Result<()> {
    let display = open_x11_display()?;
    let _display_guard = DisplayGuard(display);
    // SAFETY: `x_error_handler` has Xlib's required C ABI and static lifetime. The process-wide
    // handler only copies fields from callback-scoped storage into atomics.
    unsafe {
        XSetErrorHandler(Some(x_error_handler));
    }

    let mut xi_opcode = 0;
    let mut xi_first_event = 0;
    let mut xi_first_error = 0;
    let extension_name = CString::new("XInputExtension").expect("static extension name");
    // SAFETY: `display` is live under `_display_guard`; the extension name is NUL-terminated;
    // all output pointers refer to initialized local integers valid for this call.
    let has_xinput = unsafe {
        XQueryExtension(
            display,
            extension_name.as_ptr(),
            &mut xi_opcode,
            &mut xi_first_event,
            &mut xi_first_error,
        )
    } != 0;
    if !has_xinput {
        anyhow::bail!("XInput2 is not available on this X11 display");
    }

    let mut major = 2;
    let mut minor = 0;
    // SAFETY: `display` is live and both version pointers refer to initialized locals that remain
    // valid for the duration of `XIQueryVersion`.
    let query_result = unsafe { XIQueryVersion(display, &mut major, &mut minor) };
    if query_result != SUCCESS || major < 2 {
        anyhow::bail!("XInput2 2.0 is required for raw mouse shortcuts");
    }

    select_raw_input_events(display)?;
    // SAFETY: `display` remains live under `_display_guard`; Xlib returns its owned connection fd
    // without retaining any Rust pointer.
    let fd = unsafe { XConnectionNumber(display) };

    while !stop.load(Ordering::Acquire) {
        // SAFETY: All Xlib access is confined to this worker thread and `display` remains live.
        while unsafe { XPending(display) } > 0 {
            let mut event = MaybeUninit::<XEvent>::zeroed();
            // SAFETY: A pending event exists and `event` points to correctly sized, aligned
            // writable storage. `XNextEvent` initializes the complete XEvent value.
            unsafe {
                XNextEvent(display, event.as_mut_ptr());
            }
            // SAFETY: The immediately preceding successful `XNextEvent` initialized `event`.
            let mut event = unsafe { event.assume_init() };
            handle_xevent(display, xi_opcode, &mut event, &mut callback);
        }

        poll_x11(fd, Duration::from_millis(100))?;
    }

    Ok(())
}

fn open_x11_display() -> anyhow::Result<*mut Display> {
    // SAFETY: Xlib accepts null to select the session's DISPLAY.
    let display = unsafe { XOpenDisplay(ptr::null()) };
    anyhow::ensure!(
        !display.is_null(),
        "failed to connect to the session X11 display"
    );
    Ok(display)
}

fn select_raw_input_events(display: *mut Display) -> anyhow::Result<()> {
    // SAFETY: Callers pass a non-null display returned by `XOpenDisplay` that remains live for
    // this entire function.
    let root = unsafe { XDefaultRootWindow(display) };
    let mut mask = [0_u8; 4];
    set_xi_mask(&mut mask, XI_RAW_KEY_PRESS);
    set_xi_mask(&mut mask, XI_RAW_KEY_RELEASE);
    set_xi_mask(&mut mask, XI_RAW_BUTTON_PRESS);
    set_xi_mask(&mut mask, XI_RAW_BUTTON_RELEASE);

    let mut event_mask = XIEventMask {
        deviceid: XI_ALL_MASTER_DEVICES,
        mask_len: mask.len() as c_int,
        mask: mask.as_mut_ptr(),
    };

    reset_last_x_error();
    // SAFETY: `display` and `root` are live; `event_mask` and its four-byte backing mask remain
    // valid and mutable for the duration of the single-mask call.
    let result = unsafe { XISelectEvents(display, root, &mut event_mask, 1) };
    if result != SUCCESS {
        anyhow::bail!("failed to select XInput2 raw mouse events");
    }
    // SAFETY: `display` remains live; synchronizing it does not retain Rust-owned pointers.
    unsafe {
        XSync(display, 0);
    }
    if let Some(error) = take_last_x_error(display) {
        anyhow::bail!("failed to select XInput2 raw mouse events: {error}");
    }
    Ok(())
}

// SAFETY: Xlib invokes this only through `XSetErrorHandler` with its documented C ABI. The event
// pointer is callback-scoped and may be null, which is checked before dereferencing.
unsafe extern "C" fn x_error_handler(_display: *mut Display, event: *mut XErrorEvent) -> c_int {
    if event.is_null() {
        return 0;
    }
    // SAFETY: The null case was rejected and Xlib guarantees a valid `XErrorEvent` for the
    // duration of this callback.
    let event = unsafe { &*event };
    LAST_X_ERROR_CODE.store(event.error_code as c_int, Ordering::SeqCst);
    LAST_X_ERROR_REQUEST.store(event.request_code as c_int, Ordering::SeqCst);
    LAST_X_ERROR_MINOR.store(event.minor_code as c_int, Ordering::SeqCst);
    0
}

fn reset_last_x_error() {
    LAST_X_ERROR_CODE.store(0, Ordering::SeqCst);
    LAST_X_ERROR_REQUEST.store(0, Ordering::SeqCst);
    LAST_X_ERROR_MINOR.store(0, Ordering::SeqCst);
}

fn take_last_x_error(display: *mut Display) -> Option<String> {
    let code = LAST_X_ERROR_CODE.swap(0, Ordering::SeqCst);
    if code == 0 {
        return None;
    }
    let request = LAST_X_ERROR_REQUEST.swap(0, Ordering::SeqCst);
    let minor = LAST_X_ERROR_MINOR.swap(0, Ordering::SeqCst);
    let mut buffer = [0 as c_char; 128];
    // SAFETY: `display` is live, and `buffer` is writable C-char storage whose exact capacity is
    // passed to Xlib. `XGetErrorText` writes a NUL-terminated string within that capacity.
    unsafe {
        XGetErrorText(
            display,
            code,
            buffer.as_mut_ptr(),
            c_int::try_from(buffer.len()).unwrap_or(c_int::MAX),
        );
    }
    // SAFETY: `XGetErrorText` initialized `buffer` as a NUL-terminated C string above.
    let text = unsafe { std::ffi::CStr::from_ptr(buffer.as_ptr()) }
        .to_string_lossy()
        .into_owned();
    Some(format!(
        "{text} (error code {code}, request {request}, minor {minor})"
    ))
}

fn set_xi_mask(mask: &mut [u8], event: usize) {
    let byte = event >> 3;
    let bit = event & 7;
    if let Some(value) = mask.get_mut(byte) {
        *value |= 1 << bit;
    }
}

fn handle_xevent(
    display: *mut Display,
    xi_opcode: c_int,
    event: &mut XEvent,
    callback: &mut impl FnMut(RawShortcutEvent),
) {
    if event_type(event) != GENERIC_EVENT {
        return;
    }

    let cookie = event_cookie_mut(event);
    if cookie.extension != xi_opcode
        || !matches!(
            cookie.evtype as usize,
            XI_RAW_KEY_PRESS | XI_RAW_KEY_RELEASE | XI_RAW_BUTTON_PRESS | XI_RAW_BUTTON_RELEASE
        )
    {
        return;
    }

    // SAFETY: `cookie` is the generic-event view of the initialized XEvent and `display` is live.
    // On success Xlib owns the populated `cookie.data` until the matching `XFreeEventData` call.
    let has_data = unsafe { XGetEventData(display, cookie) } != 0;
    if !has_data {
        return;
    }

    if !cookie.data.is_null() {
        // SAFETY: `XGetEventData` succeeded, the extension and raw input event type were verified, and
        // Xlib keeps this `XIRawEvent` storage valid until `XFreeEventData` below.
        let raw = unsafe { &*(cookie.data as *const XIRawEvent) };
        match raw.evtype as usize {
            XI_RAW_KEY_PRESS => {
                if let Some(modifier) = modifier_name_for_keycode(display, raw.detail) {
                    callback(RawShortcutEvent::Key {
                        key: modifier.to_owned(),
                        pressed: true,
                    });
                }
            }
            XI_RAW_KEY_RELEASE => {
                if let Some(modifier) = modifier_name_for_keycode(display, raw.detail) {
                    callback(RawShortcutEvent::Key {
                        key: modifier.to_owned(),
                        pressed: false,
                    });
                }
            }
            XI_RAW_BUTTON_PRESS | XI_RAW_BUTTON_RELEASE => {
                if let Some(button) = mouse_button_from_x11_detail(raw.detail) {
                    callback(RawShortcutEvent::MouseButton {
                        button,
                        pressed: raw.evtype as usize == XI_RAW_BUTTON_PRESS,
                    });
                }
            }
            _ => {}
        }
    }

    // SAFETY: This exactly balances the successful `XGetEventData` call above using the same
    // live display and cookie; no reference into `cookie.data` is used afterwards.
    unsafe {
        XFreeEventData(display, cookie);
    }
}

fn event_type(event: &XEvent) -> c_int {
    // SAFETY: Xlib's XEvent union stores its `type` discriminator in the first `c_int`; `event`
    // is initialized and `XEvent`'s `c_long` storage provides sufficient alignment.
    unsafe { *(event as *const XEvent as *const c_int) }
}

fn event_cookie_mut(event: &mut XEvent) -> &mut XGenericEventCookie {
    // SAFETY: For a generic event, Xlib's XEvent union uses the `XGenericEventCookie` layout.
    // The exclusive borrow of `event` guarantees exclusive access for the returned lifetime.
    unsafe { &mut *(event as *mut XEvent as *mut XGenericEventCookie) }
}

fn modifier_name_for_keycode(display: *mut Display, keycode: c_int) -> Option<&'static str> {
    if keycode < 0 {
        return None;
    }
    // SAFETY: `display` is live and the non-negative keycode converts losslessly to Xlib's
    // unsigned keycode type; no Rust pointer is retained.
    let keysym = unsafe { XkbKeycodeToKeysym(display, keycode as c_uint, 0, 0) };
    match keysym {
        XK_SHIFT_L | XK_SHIFT_R => Some("Shift"),
        XK_CONTROL_L | XK_CONTROL_R => Some("Control"),
        XK_ALT_L | XK_ALT_R => Some("Alt"),
        XK_META_L | XK_META_R | XK_SUPER_L | XK_SUPER_R => Some("Meta"),
        _ => None,
    }
}

fn mouse_button_from_x11_detail(detail: c_int) -> Option<u16> {
    match detail {
        1 => Some(0),
        2 => Some(2),
        3 => Some(1),
        // X11 buttons 4-7 are typically wheel/tilt wheel pseudo-buttons.
        4..=7 => None,
        8 => Some(3),
        9 => Some(4),
        _ if detail > 0 => u16::try_from(detail).ok(),
        _ => None,
    }
}

fn poll_x11(fd: c_int, timeout: Duration) -> anyhow::Result<()> {
    let timeout_ms = c_int::try_from(timeout.as_millis()).unwrap_or(c_int::MAX);
    let mut fds = libc::pollfd {
        fd,
        events: libc::POLLIN,
        revents: 0,
    };
    loop {
        // SAFETY: `fds` is valid writable storage for exactly one `pollfd`; `fd` came from the
        // live Xlib connection and the timeout is bounded to `c_int` above.
        let result = unsafe { libc::poll(&mut fds, 1, timeout_ms) };
        if result >= 0 {
            return Ok(());
        }
        let error = std::io::Error::last_os_error();
        if error.kind() == std::io::ErrorKind::Interrupted {
            continue;
        }
        return Err(error).context("failed to poll the X11 display connection");
    }
}

struct DisplayGuard(*mut Display);

impl Drop for DisplayGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            // SAFETY: The guard exclusively owns this non-null pointer returned by
            // `XOpenDisplay`, and Drop runs exactly once after all uses on the worker thread.
            unsafe {
                XCloseDisplay(self.0);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ignores_nonraw_xi_events_before_requesting_cookie_data() {
        let mut event = XEvent { pad: [0; 24] };
        let cookie = event_cookie_mut(&mut event);
        cookie.type_ = GENERIC_EVENT;
        cookie.extension = 42;
        cookie.evtype = 12;
        handle_xevent(ptr::null_mut(), 42, &mut event, &mut |_| {
            panic!("unexpected XI event")
        });
    }
}
