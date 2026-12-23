//! macOS 14.0+ native `SCContentSharingPicker` presentation and main-thread runloop hosting.
//!
//! `SCContentSharingPicker` is driven out-of-process by Control Center and `replayd`, and requires
//! the host process's OS main thread to pump `CFRunLoop` / GCD's main queue. Keeping AppKit
//! initialization lazy on the first `SystemPicker` invocation preserves headless startup for
//! capability probes, audio discovery, and non-interactive worker tests.

use crate::{MacCaptureError, capture::native_error, fit_resolution};
use dispatch2::DispatchQueue;
use objc2::{
    AnyThread, DefinedClass, define_class, msg_send,
    rc::{Retained, autoreleasepool},
    runtime::{AnyClass, AnyObject, ProtocolObject},
};
use objc2_core_foundation::{
    CFRunLoop, CFRunLoopSource, CFRunLoopSourceContext, kCFRunLoopCommonModes,
};
use objc2_foundation::{NSError, NSNumber, NSObject, NSObjectProtocol, NSThread};
use objc2_screen_capture_kit::{
    SCContentFilter, SCContentSharingPicker, SCContentSharingPickerConfiguration,
    SCContentSharingPickerMode, SCContentSharingPickerObserver, SCShareableContentStyle, SCStream,
};
use std::{
    process::ExitCode,
    ptr,
    sync::{
        Arc, Once,
        atomic::{AtomicBool, Ordering},
        mpsc as sync_mpsc,
    },
    time::{Duration, Instant},
};
use tungstn_media::VideoResolution;

#[allow(
    unsafe_code,
    reason = "Link AppKit framework for lazy NSApplication runtime lookup without adding objc2-app-kit"
)]
#[link(name = "AppKit", kind = "framework")]
unsafe extern "C" {}

const PICKER_CONTROL_TIMEOUT: Duration = Duration::from_secs(5);
const PICKER_TEARDOWN_TIMEOUT: Duration = Duration::from_secs(1);
const FALLBACK_CONTENT_WIDTH: u32 = 1_920;
const FALLBACK_CONTENT_HEIGHT: u32 = 1_080;

static MAIN_RUNLOOP_ACTIVE: AtomicBool = AtomicBool::new(false);

/// Return whether Apple's native `SCContentSharingPicker` API is available at runtime.
///
/// Uses `objc2::available!(macos = 14.0)` plus dynamic Objective-C class lookup so binaries
/// targeting macOS 12.3–13.x carry zero strong macOS 14.0+ symbols.
pub fn is_system_picker_available() -> bool {
    objc2::available!(macos = 14.0)
        && AnyClass::get(c"SCContentSharingPicker").is_some()
        && AnyClass::get(c"SCContentSharingPickerConfiguration").is_some()
}

/// Host the OS main thread in a CoreFoundation runloop while `worker` executes on a dedicated
/// thread, exiting cleanly with the worker's [`ExitCode`] once it completes.
///
/// Pure CoreFoundation (`CFRunLoop::run`) drains `dispatch_get_main_queue()` with zero AppKit or
/// WindowServer initialization until a capture actually invokes `SCContentSharingPicker`.
#[allow(
    unsafe_code,
    reason = "install a no-op CFRunLoopSource to keep the main CFRunLoop alive until worker exit"
)]
pub fn run_with_main_runloop<F>(worker: F) -> ExitCode
where
    F: FnOnce() -> ExitCode + Send + 'static,
{
    let Some(main_runloop) = CFRunLoop::main() else {
        return worker();
    };
    let mut context = CFRunLoopSourceContext {
        version: 0,
        info: ptr::null_mut(),
        retain: None,
        release: None,
        copyDescription: None,
        equal: None,
        hash: None,
        schedule: None,
        cancel: None,
        perform: Some(noop_runloop_source_perform),
    };
    // SAFETY: version-0 CFRunLoopSourceContext with null info and a valid C-unwind perform stub;
    // the source is removed and invalidated on this thread before returning.
    let Some(keepalive) = (unsafe { CFRunLoopSource::new(None, 0, &mut context) }) else {
        return worker();
    };
    // SAFETY: kCFRunLoopCommonModes is an immutable exported CoreFoundation mode constant.
    let common_modes = unsafe { kCFRunLoopCommonModes };
    main_runloop.add_source(Some(&keepalive), common_modes);
    MAIN_RUNLOOP_ACTIVE.store(true, Ordering::Release);

    let handle = match std::thread::Builder::new()
        .name("video-worker-runtime".into())
        .spawn(move || {
            let _stop_on_exit = StopMainRunloopGuard;
            worker()
        }) {
        Ok(handle) => handle,
        Err(error) => {
            tracing::error!(%error, "failed to spawn worker runtime thread");
            MAIN_RUNLOOP_ACTIVE.store(false, Ordering::Release);
            main_runloop.remove_source(Some(&keepalive), common_modes);
            keepalive.invalidate();
            return ExitCode::FAILURE;
        }
    };

    CFRunLoop::run();
    MAIN_RUNLOOP_ACTIVE.store(false, Ordering::Release);
    main_runloop.remove_source(Some(&keepalive), common_modes);
    keepalive.invalidate();

    match handle.join() {
        Ok(code) => code,
        Err(_) => {
            tracing::error!("worker runtime thread panicked");
            ExitCode::FAILURE
        }
    }
}

#[allow(
    unsafe_code,
    reason = "C-unwind callback signature required by CFRunLoopSourceContext"
)]
unsafe extern "C-unwind" fn noop_runloop_source_perform(_info: *mut core::ffi::c_void) {}

struct StopMainRunloopGuard;

impl Drop for StopMainRunloopGuard {
    fn drop(&mut self) {
        DispatchQueue::main().exec_async(|| {
            if let Some(current) = CFRunLoop::current() {
                current.stop();
            }
        });
    }
}

/// Lazily register the helper process with AppKit as a dockless accessory (`NSApplicationActivationPolicyAccessory`)
/// so Control Center can present `SCContentSharingPicker` even from an `LSBackgroundOnly` bundle.
#[allow(
    unsafe_code,
    reason = "initialize NSApplication lazily on the main thread via objc2 runtime messaging"
)]
fn ensure_accessory_application_on_main_thread() {
    static INIT: Once = Once::new();
    INIT.call_once(|| {
        // SAFETY: invoked strictly on the OS main thread via `DispatchQueue::main()` (or when
        // already on main). `+[NSApplication sharedApplication]`, `-[NSApplication
        // setActivationPolicy:]` (1 = NSApplicationActivationPolicyAccessory), and
        // `-[NSApplication finishLaunching]` follow AppKit's documented main-thread contract.
        unsafe {
            let Some(app_cls) = AnyClass::get(c"NSApplication") else {
                return;
            };
            let app: *mut AnyObject = msg_send![app_cls, sharedApplication];
            if app.is_null() {
                return;
            }
            let _: bool = msg_send![app, setActivationPolicy: 1_isize];
            let _: () = msg_send![app, finishLaunching];
        }
    });
}

/// Ownership wrapper transferring one retained `SCContentFilter` from the picker observer callback
/// to the dedicated capture owner thread.
pub(crate) struct SendContentFilter(Retained<SCContentFilter>);

#[allow(
    unsafe_code,
    reason = "SCContentFilter is transferred exclusively to the single native capture owner thread"
)]
// SAFETY: `SCContentFilter` is an immutable capture-target descriptor retained on delivery and
// consumed exclusively by the capture owner thread to initialize or update one `SCStream`.
unsafe impl Send for SendContentFilter {}

impl SendContentFilter {
    pub(crate) fn new(filter: Retained<SCContentFilter>) -> Self {
        Self(filter)
    }

    pub(crate) fn as_filter(&self) -> &SCContentFilter {
        &self.0
    }
}

/// Ownership wrapper moving a `PickerObserver` retain onto the main queue for removal before drop.
struct SendPickerObserver(Retained<PickerObserver>);

#[allow(
    unsafe_code,
    reason = "PickerObserver is moved exclusively to the main queue for removeObserver before drop"
)]
// SAFETY: `PickerObserver` holds only thread-safe `SyncSender` state; its `SCContentSharingPicker`
// registration and removal happen exclusively on the OS main thread.
unsafe impl Send for SendPickerObserver {}

pub(crate) enum PickerEvent {
    FilterUpdated { filter: SendContentFilter },
    Cancelled,
    Failed(MacCaptureError),
}

struct PickerObserverIvars {
    events: sync_mpsc::SyncSender<PickerEvent>,
}

const _: () = assert!(std::mem::align_of::<PickerObserverIvars>() <= 8);

define_class!(
    // SAFETY: protocol method signatures match `SCContentSharingPickerObserver`. All callbacks
    // perform non-blocking sends over `SyncSender` and retain the delivered `SCContentFilter`
    // before returning.
    #[unsafe(super(NSObject))]
    #[name = "TungstnContentSharingPickerObserver"]
    #[ivars = PickerObserverIvars]
    struct PickerObserver;

    unsafe impl NSObjectProtocol for PickerObserver {}

    unsafe impl SCContentSharingPickerObserver for PickerObserver {
        #[unsafe(method(contentSharingPicker:didCancelForStream:))]
        unsafe fn did_cancel(&self, _picker: &SCContentSharingPicker, _stream: Option<&SCStream>) {
            let _ = self.ivars().events.try_send(PickerEvent::Cancelled);
        }

        #[unsafe(method(contentSharingPicker:didUpdateWithFilter:forStream:))]
        unsafe fn did_update(
            &self,
            _picker: &SCContentSharingPicker,
            filter: &SCContentFilter,
            _stream: Option<&SCStream>,
        ) {
            if let Some(filter) = retain_content_filter(filter) {
                let _ = self
                    .ivars()
                    .events
                    .try_send(PickerEvent::FilterUpdated { filter });
            }
        }

        #[unsafe(method(contentSharingPickerStartDidFailWithError:))]
        unsafe fn start_did_fail(&self, error: &NSError) {
            let mapped = native_error("content sharing picker", error);
            let _ = self.ivars().events.try_send(PickerEvent::Failed(mapped));
        }
    }
);

#[allow(
    unsafe_code,
    reason = "retain borrowed SCContentFilter delivered by SCContentSharingPickerObserver before cross-thread transfer"
)]
fn retain_content_filter(filter: &SCContentFilter) -> Option<SendContentFilter> {
    // SAFETY: `filter` is a valid borrowed `SCContentFilter` for the duration of the observer
    // callback; `Retained::retain` acquires an owned +1 reference before transferring ownership.
    unsafe { Retained::retain(ptr::from_ref(filter).cast_mut()) }.map(SendContentFilter)
}

#[allow(
    unsafe_code,
    reason = "initialize Objective-C superclass only after installing observer ivars"
)]
impl PickerObserver {
    fn new(events: sync_mpsc::SyncSender<PickerEvent>) -> Retained<Self> {
        let this = Self::alloc().set_ivars(PickerObserverIvars { events });
        // SAFETY: `NSObject` `init` is called once on a fresh allocation with initialized ivars.
        unsafe { msg_send![super(this), init] }
    }
}

/// Active `SCContentSharingPicker` registration for one macOS 14.0+ screen-share session.
///
/// Dropping this handle always removes the observer and sets `picker.active = false` on the OS
/// main thread so macOS clears the menu bar sharing indicator immediately on teardown.
pub(crate) struct PickerSession {
    observer: Option<SendPickerObserver>,
    events: sync_mpsc::Receiver<PickerEvent>,
}

impl PickerSession {
    /// Activate and present Apple's native `SCContentSharingPicker` on the OS main thread.
    pub(crate) fn present(cancelled: &Arc<AtomicBool>) -> Result<Self, MacCaptureError> {
        if !is_system_picker_available() {
            return Err(MacCaptureError::UnsupportedSystem);
        }
        let (event_tx, event_rx) = sync_mpsc::sync_channel(8);
        let (ready_tx, ready_rx) = sync_mpsc::sync_channel(1);
        let cancelled_on_main = cancelled.clone();

        let present_on_main = move || {
            let result = autoreleasepool(|_| {
                if cancelled_on_main.load(Ordering::Acquire) {
                    return Err(MacCaptureError::Cancelled);
                }
                present_picker_on_main_thread(event_tx)
            });
            match result {
                Ok(observer) => {
                    if let Err(sync_mpsc::TrySendError::Disconnected(Ok(observer)))
                    | Err(sync_mpsc::TrySendError::Full(Ok(observer))) =
                        ready_tx.try_send(Ok(observer))
                    {
                        autoreleasepool(|_| deactivate_picker_on_main_thread(observer));
                    }
                }
                Err(error) => {
                    let _ = ready_tx.try_send(Err(error));
                }
            }
        };

        if NSThread::isMainThread_class() {
            present_on_main();
        } else if MAIN_RUNLOOP_ACTIVE.load(Ordering::Acquire) {
            DispatchQueue::main().exec_async(present_on_main);
        } else {
            return Err(MacCaptureError::UnsupportedSystem);
        }

        let deadline = Instant::now() + PICKER_CONTROL_TIMEOUT;
        let observer = loop {
            if cancelled.load(Ordering::Acquire) {
                return Err(MacCaptureError::Cancelled);
            }
            if Instant::now() >= deadline {
                return Err(MacCaptureError::Timeout);
            }
            match ready_rx.recv_timeout(Duration::from_millis(25)) {
                Ok(Ok(observer)) => break observer,
                Ok(Err(error)) => return Err(error),
                Err(sync_mpsc::RecvTimeoutError::Timeout) => {}
                Err(sync_mpsc::RecvTimeoutError::Disconnected) => {
                    return Err(MacCaptureError::Cancelled);
                }
            }
        };

        Ok(Self {
            observer: Some(observer),
            events: event_rx,
        })
    }

    /// Block until the user selects an initial source, cancels the picker, or `cancelled` fires.
    ///
    /// Unlike `SCStream` startup, waiting for interactive user selection has no short timeout.
    pub(crate) fn wait_initial_filter(
        &self,
        cancelled: &AtomicBool,
    ) -> Result<SendContentFilter, MacCaptureError> {
        loop {
            if cancelled.load(Ordering::Acquire) {
                return Err(MacCaptureError::Cancelled);
            }
            match self.events.recv_timeout(Duration::from_millis(50)) {
                Ok(PickerEvent::FilterUpdated { filter }) => return Ok(filter),
                Ok(PickerEvent::Cancelled) => return Err(MacCaptureError::Cancelled),
                Ok(PickerEvent::Failed(error)) => return Err(error),
                Err(sync_mpsc::RecvTimeoutError::Timeout) => {}
                Err(sync_mpsc::RecvTimeoutError::Disconnected) => {
                    return Err(MacCaptureError::Cancelled);
                }
            }
        }
    }

    /// Poll for a mid-share source switch initiated from macOS's Control Center menu bar item.
    pub(crate) fn try_recv(&self) -> Option<PickerEvent> {
        self.events.try_recv().ok()
    }
}

impl Drop for PickerSession {
    fn drop(&mut self) {
        let Some(observer) = self.observer.take() else {
            return;
        };
        if NSThread::isMainThread_class() {
            autoreleasepool(|_| deactivate_picker_on_main_thread(observer));
            return;
        }
        if !MAIN_RUNLOOP_ACTIVE.load(Ordering::Acquire) {
            return;
        }
        let (done_tx, done_rx) = sync_mpsc::sync_channel(1);
        DispatchQueue::main().exec_async(move || {
            autoreleasepool(|_| deactivate_picker_on_main_thread(observer));
            let _ = done_tx.try_send(());
        });
        let _ = done_rx.recv_timeout(PICKER_TEARDOWN_TIMEOUT);
    }
}

#[allow(
    unsafe_code,
    reason = "configure and present macOS 14.0+ SCContentSharingPicker exclusively on the main thread"
)]
fn present_picker_on_main_thread(
    events: sync_mpsc::SyncSender<PickerEvent>,
) -> Result<SendPickerObserver, MacCaptureError> {
    if !is_system_picker_available() {
        return Err(MacCaptureError::UnsupportedSystem);
    }
    ensure_accessory_application_on_main_thread();
    let observer = PickerObserver::new(events);
    // SAFETY: runtime availability (`macos = 14.0` + `AnyClass::get`) was just verified and this
    // function runs exclusively on the OS main thread. The observer is retained inside the returned
    // `SendPickerObserver` and removed on the main thread before being dropped.
    unsafe {
        let configuration = SCContentSharingPickerConfiguration::new();
        configuration.setAllowedPickerModes(
            SCContentSharingPickerMode::SingleWindow | SCContentSharingPickerMode::SingleDisplay,
        );
        configuration.setAllowsChangingSelectedContent(true);

        let picker = SCContentSharingPicker::sharedPicker();
        picker.setDefaultConfiguration(&configuration);
        picker.setMaximumStreamCount(Some(&NSNumber::new_usize(1)));
        picker.addObserver(ProtocolObject::from_ref(&*observer));
        picker.setActive(true);
        picker.present();
    }
    Ok(SendPickerObserver(observer))
}

#[allow(
    unsafe_code,
    reason = "remove observer and deactivate SCContentSharingPicker on the main thread before drop"
)]
fn deactivate_picker_on_main_thread(observer: SendPickerObserver) {
    if !is_system_picker_available() {
        return;
    }
    // SAFETY: runs on the OS main thread; removes the observer before `observer` is dropped so
    // Control Center never retains a dangling pointer, then deactivates the picker indicator.
    unsafe {
        let picker = SCContentSharingPicker::sharedPicker();
        picker.removeObserver(ProtocolObject::from_ref(&*observer.0));
        picker.setActive(false);
    }
    drop(observer);
}

/// Return whether a macOS 14.0+ `SCContentFilter` targets a single window rather than a display.
#[allow(
    unsafe_code,
    reason = "read macOS 14.0+ SCContentFilter.style on a valid retained filter"
)]
pub(crate) fn is_window_filter(filter: &SCContentFilter) -> bool {
    if !objc2::available!(macos = 14.0) {
        return false;
    }
    // SAFETY: `style` is a macOS 14.0+ read-only getter on a valid retained `SCContentFilter`.
    unsafe { filter.style() == SCShareableContentStyle::Window }
}

/// Compute bounded, even-dimension output pixels from a macOS 14.0+ `SCContentFilter`.
#[allow(
    unsafe_code,
    reason = "read macOS 14.0+ SCContentFilter geometry and pixel scale on a valid retained filter"
)]
pub(crate) fn resolution_from_filter(
    filter: &SCContentFilter,
    max_resolution: VideoResolution,
) -> Result<VideoResolution, MacCaptureError> {
    if !objc2::available!(macos = 14.0) {
        return Err(MacCaptureError::UnsupportedSystem);
    }
    // SAFETY: `contentRect` and `pointPixelScale` are macOS 14.0+ read-only getters on a valid
    // retained `SCContentFilter`.
    let (rect, scale) = unsafe { (filter.contentRect(), filter.pointPixelScale()) };
    resolution_from_content_rect(rect.size.width, rect.size.height, scale, max_resolution)
}

/// Pure geometry helper converting `SCContentFilter` points + scale into bounded even pixels.
pub(crate) fn resolution_from_content_rect(
    width_pt: f64,
    height_pt: f64,
    point_pixel_scale: f32,
    max_resolution: VideoResolution,
) -> Result<VideoResolution, MacCaptureError> {
    let scale = if point_pixel_scale.is_finite() && point_pixel_scale > 0.0 {
        f64::from(point_pixel_scale)
    } else {
        1.0
    };
    let width = (width_pt * scale).round();
    let height = (height_pt * scale).round();
    if width.is_finite()
        && height.is_finite()
        && (2.0..=32_768.0).contains(&width)
        && (2.0..=32_768.0).contains(&height)
    {
        return fit_resolution(width as u32, height as u32, max_resolution);
    }
    // Transitional or momentarily empty window bounds fall back safely to bounded 16:9 pixels;
    // SCStreamConfiguration preserves aspect ratio and scales cleanly into the target surface.
    fit_resolution(
        FALLBACK_CONTENT_WIDTH,
        FALLBACK_CONTENT_HEIGHT,
        max_resolution,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn picker_observer_registers_and_allocates_without_presenting_ui() {
        autoreleasepool(|_| {
            let (tx, _rx) = sync_mpsc::sync_channel(1);
            let observer = PickerObserver::new(tx);
            let class = <PickerObserver as objc2::ClassType>::class();
            assert_eq!(class.name(), c"TungstnContentSharingPickerObserver");
            assert!(observer.isKindOfClass(class));
        });
    }

    #[test]
    fn picker_session_maps_user_cancel_and_failures_cleanly() {
        let (tx, rx) = sync_mpsc::sync_channel(4);
        let session = PickerSession {
            observer: None,
            events: rx,
        };
        let cancelled = AtomicBool::new(false);
        tx.try_send(PickerEvent::Cancelled).expect("send cancel");
        assert_eq!(
            session.wait_initial_filter(&cancelled).err(),
            Some(MacCaptureError::Cancelled)
        );
        tx.try_send(PickerEvent::Failed(MacCaptureError::PermissionDenied))
            .expect("send fail");
        assert_eq!(
            session.wait_initial_filter(&cancelled).err(),
            Some(MacCaptureError::PermissionDenied)
        );
        cancelled.store(true, Ordering::Release);
        assert_eq!(
            session.wait_initial_filter(&cancelled).err(),
            Some(MacCaptureError::Cancelled)
        );
    }

    #[test]
    fn content_rect_scales_and_clamps_to_bounded_even_dimensions() {
        let cap_1080 = VideoResolution::new(1920, 1080).expect("1080p");
        let cap_source = VideoResolution::new(16_384, 16_384).expect("source cap");

        // Retina 2x display (1728x1117 pt -> 3456x2234 px) capped to 1080p preserving aspect.
        assert_eq!(
            resolution_from_content_rect(1728.0, 1117.0, 2.0, cap_1080).expect("retina display"),
            VideoResolution::new(1670, 1080).expect("even 1080p fit")
        );
        // Same Retina display at "Source" resolution keeps physical even pixels without upscaling.
        assert_eq!(
            resolution_from_content_rect(1728.0, 1117.0, 2.0, cap_source).expect("source display"),
            VideoResolution::new(3456, 2234).expect("native retina pixels")
        );
        // Odd window dimensions round down to even NV12 pixels.
        assert_eq!(
            resolution_from_content_rect(801.0, 601.0, 1.0, cap_1080).expect("odd window"),
            VideoResolution::new(800, 600).expect("even window")
        );
        // Invalid/zero scale falls back to 1x; empty contentRect falls back safely to bounded 16:9.
        assert_eq!(
            resolution_from_content_rect(1280.0, 720.0, 0.0, cap_1080).expect("zero scale"),
            VideoResolution::new(1280, 720).expect("1x fallback")
        );
        assert_eq!(
            resolution_from_content_rect(0.0, 0.0, 2.0, cap_1080).expect("empty rect fallback"),
            cap_1080
        );
        let cap_720 = VideoResolution::new(1280, 720).expect("720p");
        assert_eq!(
            resolution_from_content_rect(0.0, 0.0, 2.0, cap_720).expect("720p empty fallback"),
            cap_720
        );
    }

    #[test]
    fn system_picker_availability_matches_macos_14_runtime() {
        let expected = objc2::available!(macos = 14.0);
        assert_eq!(is_system_picker_available(), expected);
    }
}
