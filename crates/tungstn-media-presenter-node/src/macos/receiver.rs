use std::{
    collections::HashMap,
    ffi::CString,
    mem::{MaybeUninit, size_of},
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicBool, AtomicU32, Ordering},
    },
    thread::{self, JoinHandle},
};

use mach2::{
    bootstrap::{BOOTSTRAP_SUCCESS, bootstrap_port, bootstrap_register},
    kern_return::KERN_SUCCESS,
    mach_port::{
        mach_port_allocate, mach_port_deallocate, mach_port_destroy, mach_port_insert_right,
    },
    mach_time::{mach_continuous_time, mach_timebase_info, mach_timebase_info_data_t},
    message::{
        MACH_MSG_TRAILER_FORMAT_0, MACH_MSG_TYPE_COPY_SEND, MACH_MSG_TYPE_MAKE_SEND,
        MACH_MSG_TYPE_MOVE_SEND, MACH_MSGH_BITS_COMPLEX, MACH_RCV_MSG, MACH_RCV_TOO_LARGE,
        MACH_RCV_TRAILER_AUDIT, MACH_SEND_MSG, MACH_SEND_TIMEOUT, audit_token_t, mach_msg,
        mach_msg_audit_trailer_t, mach_msg_destroy, mach_msg_header_t,
    },
    port::{MACH_PORT_NULL, MACH_PORT_RIGHT_RECEIVE, mach_port_t},
    traps::mach_task_self,
};
use napi::{Error, Result, Status, threadsafe_function::ThreadsafeFunctionCallMode};
use objc2_core_foundation::CFRetained;
use objc2_io_surface::IOSurfaceRef;
use tungstn_media_presentation_protocol::{
    PRESENTATION_NONCE_SIZE, PresentationFrameDescriptor, format_pixel_format_fourcc,
};

use super::{
    PresentationCallback,
    wire::{
        FRAME_MESSAGE_ID, FrameMessage, FrameReceiveBuffer, NativePresentationFrame,
        SHUTDOWN_MESSAGE_ID, ShutdownMessage,
    },
};

// mach/message.h encodes MACH_RCV_TRAILER_ELEMENTS in bits 24..27; format zero is implicit.
const AUDIT_TRAILER_OPTIONS: i32 = (MACH_RCV_TRAILER_AUDIT << 24) as i32;

// SAFETY: libbsm accepts a kernel-populated audit token by value.
#[link(name = "bsm")]
unsafe extern "C" {
    fn audit_token_to_pid(token: audit_token_t) -> libc::pid_t;
    fn audit_token_to_euid(token: audit_token_t) -> libc::uid_t;
}

const MAX_ACTIVE_TRACKS: usize = 4;
const MAX_HELD_SURFACES_PER_TRACK: usize = 3;
const MAX_HELD_SURFACES: usize = MAX_ACTIVE_TRACKS * MAX_HELD_SURFACES_PER_TRACK;
const SERVICE_PREFIX: &str = "chat.tungstn.presenter.";

struct HeldSurface {
    _surface: SendableIosurface,
    track_id: String,
}

struct HeldSurfaces {
    by_token: HashMap<u64, HeldSurface>,
    by_track: HashMap<String, usize>,
}

impl HeldSurfaces {
    fn new() -> Self {
        Self {
            by_token: HashMap::new(),
            by_track: HashMap::new(),
        }
    }

    fn insert(&mut self, token: u64, track_id: String, surface: SendableIosurface) -> bool {
        if self.by_token.len() >= MAX_HELD_SURFACES
            || self.by_token.contains_key(&token)
            || self.by_track.get(&track_id).copied().unwrap_or_default()
                >= MAX_HELD_SURFACES_PER_TRACK
        {
            return false;
        }
        *self.by_track.entry(track_id.clone()).or_default() += 1;
        self.by_token.insert(
            token,
            HeldSurface {
                _surface: surface,
                track_id,
            },
        );
        true
    }

    fn remove(&mut self, token: u64) {
        let Some(held) = self.by_token.remove(&token) else {
            return;
        };
        let remove_track = if let Some(count) = self.by_track.get_mut(&held.track_id) {
            *count -= 1;
            *count == 0
        } else {
            false
        };
        if remove_track {
            self.by_track.remove(&held.track_id);
        }
    }
}

/// Owns the +1 reference returned by `IOSurfaceLookupFromMachPort`.
///
/// IOSurface capabilities are process-shared and may be retained or released on a different
/// thread than lookup. The generated CoreFoundation binding conservatively omits `Send` for the
/// untyped IOSurfaceRef, so this adapter records that platform guarantee at the ownership seam.
struct SendableIosurface {
    _surface: CFRetained<IOSurfaceRef>,
}

// SAFETY: this adapter only owns/releases a process-shared IOSurface reference; no CPU mapping
// or thread-affine access is transferred. Access to the surrounding collection is mutex-guarded.
unsafe impl Send for SendableIosurface {}

pub(crate) struct ReceiverState {
    expected_pid: AtomicU32,
    closed: AtomicBool,
    nonce: [u8; PRESENTATION_NONCE_SIZE],
    receive_port: mach_port_t,
    reported_callback_failure: AtomicBool,
    reported_descriptor_rejection: AtomicBool,
    reported_envelope_rejection: AtomicBool,
    reported_frame_rejection: AtomicBool,
    reported_surface_capacity: AtomicBool,
    reported_surface_lookup_failure: AtomicBool,
    surface_contract_rejections: Mutex<HashMap<(String, u32, u32), u64>>,
    surfaces: Mutex<HeldSurfaces>,
    thread: Mutex<Option<JoinHandle<()>>>,
}

impl ReceiverState {
    pub(crate) fn new(service_name: String, nonce_hex: String) -> Result<Self> {
        validate_service_name(&service_name)?;
        let nonce = parse_nonce(&nonce_hex)?;
        Ok(Self::from_port(
            create_registered_port(&service_name)?,
            nonce,
        ))
    }

    fn from_port(receive_port: mach_port_t, nonce: [u8; PRESENTATION_NONCE_SIZE]) -> Self {
        Self {
            expected_pid: AtomicU32::new(0),
            closed: AtomicBool::new(false),
            nonce,
            receive_port,
            reported_callback_failure: AtomicBool::new(false),
            reported_descriptor_rejection: AtomicBool::new(false),
            reported_envelope_rejection: AtomicBool::new(false),
            reported_frame_rejection: AtomicBool::new(false),
            reported_surface_capacity: AtomicBool::new(false),
            reported_surface_lookup_failure: AtomicBool::new(false),
            surface_contract_rejections: Mutex::new(HashMap::new()),
            surfaces: Mutex::new(HeldSurfaces::new()),
            thread: Mutex::new(None),
        }
    }

    pub(crate) fn set_expected_pid(&self, pid: u32) {
        self.expected_pid.store(pid, Ordering::Release);
    }

    pub(crate) fn start(self: &Arc<Self>, callback: PresentationCallback) -> Result<()> {
        let mut thread_slot = self.thread.lock().map_err(poisoned_lock)?;
        if thread_slot.is_some() {
            return Err(Error::new(
                Status::InvalidArg,
                "presentation receiver already started",
            ));
        }
        let state = Arc::clone(self);
        *thread_slot = Some(
            thread::Builder::new()
                .name("tungstn-macos-presentation".to_owned())
                .spawn(move || {
                    receive_loop(&state, |message| {
                        handle_frame_message(&state, &callback, message)
                    })
                })
                .map_err(|error| Error::new(Status::GenericFailure, error.to_string()))?,
        );
        Ok(())
    }

    pub(crate) fn release(&self, frame_token: &str) -> Result<()> {
        let token = frame_token
            .parse::<u64>()
            .map_err(|_| Error::new(Status::InvalidArg, "invalid presentation frame token"))?;
        self.surfaces.lock().map_err(poisoned_lock)?.remove(token);
        Ok(())
    }

    pub(crate) fn close(&self) -> Result<()> {
        if !self.closed.swap(true, Ordering::AcqRel) {
            send_wakeup(self.receive_port, SHUTDOWN_MESSAGE_ID);
        }
        if let Some(thread) = self.thread.lock().map_err(poisoned_lock)?.take() {
            let _ = thread.join();
        }
        // Electron may still import or present a previously delivered surface. Each
        // retained reference belongs to its frame token until release or receiver drop.
        Ok(())
    }
}

impl Drop for ReceiverState {
    fn drop(&mut self) {
        // SAFETY: this state owns the receive right; the receiver's Arc prevents dropping it
        // while the receive loop is running. Destruction releases the remaining port rights.
        unsafe {
            mach_port_destroy(mach_task_self(), self.receive_port);
        }
    }
}

fn receive_loop(state: &ReceiverState, mut frame_received: impl FnMut(&mut FrameMessage)) {
    while !state.closed.load(Ordering::Acquire) {
        let mut buffer = MaybeUninit::<FrameReceiveBuffer>::zeroed();
        // SAFETY: the aligned writable buffer includes the message and trailer, and the
        // supplied receive size is its actual capacity. The state keeps the receive right alive.
        let result = unsafe {
            mach_msg(
                (&raw mut (*buffer.as_mut_ptr()).message.header),
                MACH_RCV_MSG | AUDIT_TRAILER_OPTIONS,
                0,
                u32::try_from(size_of::<FrameReceiveBuffer>()).unwrap_or(u32::MAX),
                state.receive_port,
                0,
                MACH_PORT_NULL,
            )
        };
        // Without MACH_RCV_LARGE the kernel discards an oversized envelope.
        if result == MACH_RCV_TOO_LARGE {
            continue;
        }
        if result != KERN_SUCCESS {
            if !state.closed.load(Ordering::Acquire) {
                eprintln!("[presentation] Mach receive failed: {result}");
            }
            break;
        }
        // SAFETY: the C wire structure contains integer/byte fields, all initially zeroed;
        // a successful receive writes within that buffer, and envelope validation follows.
        let mut buffer = unsafe { buffer.assume_init() };
        // Only an exact-sized frame places its kernel-supplied trailer at buffer.trailer.
        if buffer.message.header.msgh_id == SHUTDOWN_MESSAGE_ID
            || buffer.message.header.msgh_size != FrameMessage::expected_size()
            || !trusted_sender(&buffer.trailer, state.expected_pid.load(Ordering::Acquire))
        {
            // SAFETY: release any rights in this successfully received envelope. The
            // local closed flag is the sole authority to terminate the receive loop.
            unsafe { mach_msg_destroy(&raw mut buffer.message.header) };
            continue;
        }
        frame_received(&mut buffer.message);
    }
}

fn handle_frame_message(
    state: &ReceiverState,
    callback: &PresentationCallback,
    message: &mut FrameMessage,
) {
    if !valid_envelope(message) {
        if !state
            .reported_envelope_rejection
            .swap(true, Ordering::Relaxed)
        {
            eprintln!(
                "[presentation] Rejected Mach frame envelope: id={} size={} expected_size={} bits=0x{:x} descriptor_count={} port_type={} disposition={}",
                message.header.msgh_id,
                message.header.msgh_size,
                FrameMessage::expected_size(),
                message.header.msgh_bits,
                message.body.msgh_descriptor_count,
                message.surface.type_,
                message.surface.disposition
            );
        }
        // SAFETY: this is an unmodified, successfully received Mach envelope. The kernel
        // translated its descriptors; destroy releases its unconsumed rights exactly once.
        unsafe { mach_msg_destroy(&raw mut message.header) };
        return;
    }
    if let Err(error) = message.descriptor.validate(&state.nonce) {
        if !state
            .reported_descriptor_rejection
            .swap(true, Ordering::Relaxed)
        {
            eprintln!("[presentation] Rejected frame descriptor: {error:?}");
        }
        // SAFETY: the validated received envelope still owns every descriptor right.
        unsafe { mach_msg_destroy(&raw mut message.header) };
        return;
    }
    let surface_port = message.surface.name;
    let Some(surface) = IOSurfaceRef::lookup_from_mach_port(surface_port) else {
        if !state
            .reported_surface_lookup_failure
            .swap(true, Ordering::Relaxed)
        {
            eprintln!("[presentation] IOSurface lookup from Mach port failed");
        }
        // SAFETY: lookup failed without consuming the envelope's received send right.
        unsafe { mach_msg_destroy(&raw mut message.header) };
        return;
    };
    // SAFETY: the validated envelope owns this send right. Lookup retained a separate
    // IOSurface reference, so the right is released once without destroying the message again.
    unsafe {
        mach_port_deallocate(mach_task_self(), surface_port);
    }

    if let Err(error) = validate_importable_surface(&message.descriptor, &surface) {
        record_surface_contract_rejection(state, &message.descriptor, &surface, &error);
        return;
    }

    let token = message.descriptor.frame_token;
    let native_receive_monotonic_us = macos_continuous_time_us();
    let surface_pointer = (&*surface as *const IOSurfaceRef).addr();
    let frame = match NativePresentationFrame::from_descriptor(
        &message.descriptor,
        surface_pointer,
        native_receive_monotonic_us,
    ) {
        Ok(frame) => frame,
        Err(error) => {
            if !state.reported_frame_rejection.swap(true, Ordering::Relaxed) {
                eprintln!("[presentation] Rejected native presentation frame: {error}");
            }
            return;
        }
    };
    let track_id = frame.track_id.clone();
    let inserted = state.surfaces.lock().is_ok_and(|mut surfaces| {
        surfaces.insert(token, track_id, SendableIosurface { _surface: surface })
    });
    if !inserted {
        if !state
            .reported_surface_capacity
            .swap(true, Ordering::Relaxed)
        {
            eprintln!(
                "[presentation] Native surface capacity reached; dropping newest frame (per_track={MAX_HELD_SURFACES_PER_TRACK}, total={MAX_HELD_SURFACES})"
            );
        }
        return;
    }
    let callback_status = callback.call(frame, ThreadsafeFunctionCallMode::NonBlocking);
    if callback_status != Status::Ok {
        if !state
            .reported_callback_failure
            .swap(true, Ordering::Relaxed)
        {
            eprintln!("[presentation] Failed to queue frame callback: {callback_status:?}");
        }
        if let Ok(mut surfaces) = state.surfaces.lock() {
            surfaces.remove(token);
        }
    }
}

fn validate_importable_surface(
    descriptor: &PresentationFrameDescriptor,
    surface: &IOSurfaceRef,
) -> std::result::Result<(), SurfaceContractError> {
    validate_surface_contract_values(
        descriptor,
        surface.pixel_format(),
        surface.width(),
        surface.height(),
    )
}

fn validate_surface_contract_values(
    descriptor: &PresentationFrameDescriptor,
    actual_pixel_format: u32,
    actual_width: usize,
    actual_height: usize,
) -> std::result::Result<(), SurfaceContractError> {
    if actual_pixel_format != descriptor.surface_pixel_format {
        return Err(SurfaceContractError::PixelFormat {
            actual: actual_pixel_format,
            expected: descriptor.surface_pixel_format,
        });
    }
    let expected_width = usize::try_from(descriptor.width).unwrap_or(usize::MAX);
    let expected_height = usize::try_from(descriptor.height).unwrap_or(usize::MAX);
    if actual_width != expected_width || actual_height != expected_height {
        return Err(SurfaceContractError::Dimensions {
            actual_width,
            actual_height,
            expected_width,
            expected_height,
        });
    }
    Ok(())
}

fn record_surface_contract_rejection(
    state: &ReceiverState,
    descriptor: &PresentationFrameDescriptor,
    surface: &IOSurfaceRef,
    error: &SurfaceContractError,
) {
    let track_id = descriptor.track_id().unwrap_or("<invalid>").to_owned();
    let actual_format = surface.pixel_format();
    let key = (
        track_id.clone(),
        descriptor.surface_pixel_format,
        actual_format,
    );
    let rejection_count = state
        .surface_contract_rejections
        .lock()
        .ok()
        .map(|mut counts| {
            let count = counts.entry(key).or_default();
            *count = count.saturating_add(1);
            *count
        })
        .unwrap_or_default();
    if rejection_count == 1 || rejection_count.is_power_of_two() {
        eprintln!(
            "[presentation] Rejected incompatible IOSurface track={track_id} expected={} actual={} count={rejection_count}: {error}",
            format_pixel_format_fourcc(descriptor.surface_pixel_format),
            format_pixel_format_fourcc(actual_format),
        );
    }
}

#[derive(Debug)]
enum SurfaceContractError {
    Dimensions {
        actual_width: usize,
        actual_height: usize,
        expected_width: usize,
        expected_height: usize,
    },
    PixelFormat {
        actual: u32,
        expected: u32,
    },
}

impl std::fmt::Display for SurfaceContractError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Dimensions {
                actual_width,
                actual_height,
                expected_width,
                expected_height,
            } => write!(
                formatter,
                "surface dimensions {actual_width}x{actual_height} do not match descriptor {expected_width}x{expected_height}"
            ),
            Self::PixelFormat { actual, expected } => write!(
                formatter,
                "surface format {} does not match descriptor {}",
                format_pixel_format_fourcc(*actual),
                format_pixel_format_fourcc(*expected)
            ),
        }
    }
}

fn macos_continuous_time_us() -> i64 {
    static TIMEBASE: OnceLock<mach_timebase_info_data_t> = OnceLock::new();
    let timebase = TIMEBASE.get_or_init(|| {
        let mut info = mach_timebase_info_data_t::default();
        // SAFETY: the output pointer is aligned, writable and valid for this synchronous call.
        let result = unsafe { mach_timebase_info(&raw mut info) };
        if result != KERN_SUCCESS || info.denom == 0 {
            return mach_timebase_info_data_t { numer: 1, denom: 1 };
        }
        info
    });
    // SAFETY: this process-wide monotonic clock has no arguments or thread-affine state.
    let ticks = unsafe { mach_continuous_time() };
    let nanos =
        u128::from(ticks).saturating_mul(u128::from(timebase.numer)) / u128::from(timebase.denom);
    i64::try_from(nanos / 1_000).unwrap_or(i64::MAX)
}

fn trusted_sender(trailer: &mach_msg_audit_trailer_t, pid: u32) -> bool {
    pid != 0
        && trailer.msgh_trailer_type == MACH_MSG_TRAILER_FORMAT_0
        && trailer.msgh_trailer_size as usize == size_of::<mach_msg_audit_trailer_t>()
        // SAFETY: the validated audit trailer was supplied by the kernel; geteuid has no preconditions.
        && unsafe {
            audit_token_to_pid(trailer.msgh_audit) as u32 == pid
            && audit_token_to_euid(trailer.msgh_audit) == libc::geteuid()
        }
}

fn valid_envelope(message: &FrameMessage) -> bool {
    message.header.msgh_id == FRAME_MESSAGE_ID
        && message.header.msgh_size == FrameMessage::expected_size()
        && message.header.msgh_remote_port == MACH_PORT_NULL
        && message.header.msgh_voucher_port == MACH_PORT_NULL
        && message.header.msgh_bits & MACH_MSGH_BITS_COMPLEX != 0
        && message.body.msgh_descriptor_count == 1
        && message.surface.type_ == 0
        && matches!(
            u32::from(message.surface.disposition),
            MACH_MSG_TYPE_MOVE_SEND | MACH_MSG_TYPE_COPY_SEND
        )
}

fn create_local_port() -> Result<mach_port_t> {
    let mut port = MACH_PORT_NULL;
    // SAFETY: obtaining the current task's borrowed port requires no additional preconditions.
    let task = unsafe { mach_task_self() };
    // SAFETY: the output slot is writable; on success this function owns the new receive right.
    let allocate_result = unsafe { mach_port_allocate(task, MACH_PORT_RIGHT_RECEIVE, &mut port) };
    if allocate_result != KERN_SUCCESS {
        return Err(mach_error(
            "allocate presentation receive port",
            allocate_result,
        ));
    }
    // SAFETY: port is our live receive right; MAKE_SEND creates a send right for that port.
    let insert_result =
        unsafe { mach_port_insert_right(task, port, port, MACH_MSG_TYPE_MAKE_SEND) };
    if insert_result != KERN_SUCCESS {
        // SAFETY: release the receive right owned by this failing initialization path.
        unsafe { mach_port_destroy(task, port) };
        return Err(mach_error("create presentation send right", insert_result));
    }
    Ok(port)
}

fn create_registered_port(service_name: &str) -> Result<mach_port_t> {
    let name = CString::new(service_name)
        .map_err(|_| Error::new(Status::InvalidArg, "invalid presentation service name"))?;
    let port = create_local_port()?;
    // SAFETY: the process bootstrap port and our send right are live; name is a NUL-terminated
    // CString retained for the call. bootstrap_register treats the name as input only.
    let register_result =
        unsafe { bootstrap_register(bootstrap_port, name.as_ptr().cast_mut(), port) };
    if register_result != BOOTSTRAP_SUCCESS as i32 {
        // SAFETY: initialization still owns this port; registration did not transfer ownership.
        unsafe { mach_port_destroy(mach_task_self(), port) };
        return Err(mach_error(
            "register presentation Mach service",
            register_result,
        ));
    }
    Ok(port)
}

fn send_wakeup(port: mach_port_t, id: i32) {
    let mut message = ShutdownMessage {
        header: mach_msg_header_t {
            msgh_bits: MACH_MSG_TYPE_COPY_SEND,
            msgh_size: u32::try_from(size_of::<ShutdownMessage>()).unwrap_or(0),
            msgh_remote_port: port,
            msgh_local_port: MACH_PORT_NULL,
            msgh_voucher_port: MACH_PORT_NULL,
            msgh_id: id,
        },
    };
    // SAFETY: the initialized header is the entire non-complex message; COPY_SEND borrows
    // the live state's send right. Zero timeout makes a failed/closed receiver nonblocking.
    unsafe {
        mach_msg(
            &raw mut message.header,
            MACH_SEND_MSG | MACH_SEND_TIMEOUT,
            message.header.msgh_size,
            0,
            MACH_PORT_NULL,
            0,
            MACH_PORT_NULL,
        );
    }
}

fn validate_service_name(service_name: &str) -> Result<()> {
    if !service_name.starts_with(SERVICE_PREFIX) || service_name.len() >= 128 {
        return Err(Error::new(
            Status::InvalidArg,
            "invalid presentation service name",
        ));
    }
    Ok(())
}

fn parse_nonce(value: &str) -> Result<[u8; PRESENTATION_NONCE_SIZE]> {
    if value.len() != PRESENTATION_NONCE_SIZE * 2 {
        return Err(Error::new(Status::InvalidArg, "invalid presentation nonce"));
    }
    let mut nonce = [0_u8; PRESENTATION_NONCE_SIZE];
    for (index, byte) in nonce.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&value[index * 2..index * 2 + 2], 16)
            .map_err(|_| Error::new(Status::InvalidArg, "invalid presentation nonce"))?;
    }
    Ok(nonce)
}

fn mach_error(operation: &str, result: i32) -> Error {
    Error::new(
        Status::GenericFailure,
        format!("{operation} failed with Mach status {result}"),
    )
}

fn poisoned_lock<T>(_: std::sync::PoisonError<T>) -> Error {
    Error::new(
        Status::GenericFailure,
        "presentation receiver lock was poisoned",
    )
}

#[cfg(test)]
mod tests {
    use tungstn_media_presentation_protocol::{
        PRESENTATION_NONCE_SIZE, PRESENTATION_PIXEL_FORMAT_NV12_FULL_RANGE_FOURCC,
        PRESENTATION_PIXEL_FORMAT_NV12_VIDEO_RANGE_FOURCC, PresentationFrameDescriptor,
        PresentationFrameMetadata, PresentationPixelFormat, PresentationPreparationPath,
    };

    use super::{HeldSurfaces, SurfaceContractError, validate_surface_contract_values};

    fn normalized_nv12_descriptor() -> PresentationFrameDescriptor {
        let nonce = [4; PRESENTATION_NONCE_SIZE];
        PresentationFrameDescriptor::new(PresentationFrameMetadata {
            track_id: "TR_screen",
            frame_token: 1,
            pixel_format: PresentationPixelFormat::Nv12,
            source_pixel_format: PRESENTATION_PIXEL_FORMAT_NV12_FULL_RANGE_FOURCC,
            preparation_path: PresentationPreparationPath::NativePixelTransfer,
            preparation_duration_us: 500,
            width: 1_920,
            height: 1_080,
            rotation_degrees: 0,
            webrtc_render_deadline_us: 20_000,
            decode_output_webrtc_clock_us: 10_000,
            render_lead_us: 10_000,
            decode_output_monotonic_us: 1_000_000,
            render_deadline_epoch_us: 1_700_000_000_010_000,
            decode_output_epoch_us: 1_700_000_000_000_000,
            presentation_epoch: 1,
            nonce,
        })
        .expect("descriptor")
    }

    #[test]
    fn receiver_ignores_foreign_wakeups_and_preserves_delivered_surfaces_through_close() {
        use super::*;
        use objc2_core_foundation::{CFDictionary, CFNumber, CFString};
        use objc2_io_surface::kIOSurfaceAllocSize;
        let port = create_local_port().expect("local port");
        let state = Arc::new(ReceiverState::from_port(port, [3; PRESENTATION_NONCE_SIZE]));
        // SAFETY: the documented allocation-size key takes a positive CFNumber byte count.
        let surface = unsafe {
            let properties = CFDictionary::<CFString, CFNumber>::from_slices(
                &[kIOSurfaceAllocSize],
                &[&CFNumber::new_i64(4096)],
            );
            IOSurfaceRef::new(properties.as_opaque())
        }
        .expect("test IOSurface");
        assert!(state.surfaces.lock().expect("surfaces").insert(
            7,
            "track".into(),
            SendableIosurface { _surface: surface }
        ));
        let (sent, observed) = std::sync::mpsc::channel();
        let receiver = state.clone();
        *state.thread.lock().expect("thread") = Some(thread::spawn(move || {
            receive_loop(&receiver, |_| sent.send(()).expect("test receiver"));
        }));
        send_wakeup(port, SHUTDOWN_MESSAGE_ID);
        state.set_expected_pid(std::process::id());
        // A full-size notification exercises the real kernel trailer without creating a surface.
        // SAFETY: the non-complex message contains only initialized integers. The kernel copies
        // exactly its stated size and adds its own audit trailer on the receive side.
        unsafe {
            let mut frame = MaybeUninit::<FrameMessage>::zeroed().assume_init();
            frame.header.msgh_id = FRAME_MESSAGE_ID;
            frame.header.msgh_bits = MACH_MSG_TYPE_COPY_SEND;
            frame.header.msgh_remote_port = port;
            frame.header.msgh_size = FrameMessage::expected_size();
            assert_eq!(
                mach_msg(
                    &raw mut frame.header,
                    MACH_SEND_MSG,
                    frame.header.msgh_size,
                    0,
                    MACH_PORT_NULL,
                    0,
                    MACH_PORT_NULL
                ),
                KERN_SUCCESS
            );
        }
        observed
            .recv_timeout(std::time::Duration::from_secs(2))
            .expect("receiver continued");
        state.close().expect("local close");
        assert!(
            state
                .surfaces
                .lock()
                .expect("surfaces")
                .by_token
                .contains_key(&7)
        );
        state.release("7").expect("release");
        assert!(state.surfaces.lock().expect("surfaces").by_token.is_empty());
    }

    #[test]
    fn audit_trailer_requires_the_bound_pid_and_effective_user() {
        use super::*;
        let pid = std::process::id();
        // SAFETY: geteuid takes no arguments.
        let uid = unsafe { libc::geteuid() };
        let mut trailer = mach_msg_audit_trailer_t {
            msgh_trailer_type: MACH_MSG_TRAILER_FORMAT_0,
            msgh_trailer_size: size_of::<mach_msg_audit_trailer_t>() as u32,
            ..Default::default()
        };
        // Darwin's audit_token_t stores the effective UID and PID in words 1 and 5.
        trailer.msgh_audit.val[1] = uid;
        trailer.msgh_audit.val[5] = pid;
        assert!(trusted_sender(&trailer, pid));
        assert!(!trusted_sender(&trailer, 0));
        assert!(!trusted_sender(&trailer, pid + 1));
        trailer.msgh_audit.val[1] ^= 1;
        assert!(!trusted_sender(&trailer, pid));
    }

    #[test]
    fn rejects_unexpected_header_rights() {
        use super::*;
        // SAFETY: FrameMessage contains only integer wire fields.
        let mut frame = unsafe { MaybeUninit::<FrameMessage>::zeroed().assume_init() };
        frame.header.msgh_id = FRAME_MESSAGE_ID;
        frame.header.msgh_size = FrameMessage::expected_size();
        frame.header.msgh_bits = MACH_MSGH_BITS_COMPLEX;
        frame.body.msgh_descriptor_count = 1;
        frame.surface.disposition = MACH_MSG_TYPE_MOVE_SEND as u8;
        assert!(valid_envelope(&frame));
        frame.header.msgh_voucher_port = 1;
        assert!(!valid_envelope(&frame));
        frame.header.msgh_voucher_port = MACH_PORT_NULL;
        frame.header.msgh_remote_port = 1;
        assert!(!valid_envelope(&frame));
    }

    #[test]
    fn full_range_surface_is_rejected_before_held_surface_insertion() {
        let descriptor = normalized_nv12_descriptor();
        let held = HeldSurfaces::new();
        let result = validate_surface_contract_values(
            &descriptor,
            PRESENTATION_PIXEL_FORMAT_NV12_FULL_RANGE_FOURCC,
            1_920,
            1_080,
        );

        assert!(matches!(
            result,
            Err(SurfaceContractError::PixelFormat { .. })
        ));
        assert!(held.by_token.is_empty());
        assert!(held.by_track.is_empty());
    }

    #[test]
    fn exact_video_range_surface_and_dimensions_are_accepted() {
        let descriptor = normalized_nv12_descriptor();
        validate_surface_contract_values(
            &descriptor,
            PRESENTATION_PIXEL_FORMAT_NV12_VIDEO_RANGE_FOURCC,
            1_920,
            1_080,
        )
        .expect("compatible surface");
    }
}
