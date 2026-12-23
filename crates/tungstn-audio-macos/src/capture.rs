//! Native macOS Core Audio Process Tap capture engine.
//!
//! Architecture overview:
//! - **Stage 1 (Core Audio HAL RT IOProc):** Pure C function pointer (`AudioDeviceCreateIOProcID`)
//!   with zero heap allocations, zero blocking locks, zero syscalls, and zero Objective-C calls.
//!   Copies raw `Float32` PCM and `AudioTimeStamp` metadata into a pre-allocated lock-free SPSC
//!   ring buffer (`SpscAudioProducer` / `SpscAudioConsumer`).
//! - **Stage 2 (Dedicated Worker OS Thread):** Drains the SPSC ring, converts native PCM via
//!   `AudioFormatConverter` into canonical 48 kHz stereo `i16`, frames 10 ms
//!   packets via [`tungstn_media::ScreenAudioFramer`], manages 5 ms raised-cosine crossfades and
//!   host-clock-paced silence bridging across idle apps (`PendingApp`) and device/sample-rate
//!   switches, and delivers bounded [`ScreenAudioPcmFrame`] packets to [`ScreenAudioCaptureSession`].
//! - **Deterministic RAII Teardown:** Every Core Audio resource is dropped in strict reverse order
//!   (property listeners -> `AudioDeviceStop` -> `AudioDeviceDestroyIOProcID` -> `IoProcContext`
//!   reclaim -> `AudioHardwareDestroyAggregateDevice` -> `AudioHardwareDestroyProcessTap`).

#[cfg(any(target_os = "macos", test))]
use std::cell::UnsafeCell;
use std::fmt;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(any(target_os = "macos", test))]
use std::sync::atomic::{AtomicU64, AtomicUsize};
use std::thread::JoinHandle;

use tokio::sync::mpsc;
#[cfg(any(target_os = "macos", test))]
use tungstn_media::{
    FramedScreenAudioPacket, HostClockSilenceBridge, SCREEN_AUDIO_CHANNELS,
    SCREEN_AUDIO_DEFAULT_REBUILD_BUDGET_US, SCREEN_AUDIO_FADE_FRAMES,
    SCREEN_AUDIO_FRAME_DURATION_US, SCREEN_AUDIO_FRAME_INTERLEAVED_SAMPLES,
    SCREEN_AUDIO_FRAME_SAMPLES_PER_CHANNEL, ScreenAudioFramer, SilenceBridgeError, StereoFadeState,
    sample_frames_to_us,
};

use crate::{ScreenAudioCaptureTarget, ScreenAudioError, ScreenAudioPcmFrame};

/// Consecutive exact-zero 10 ms frames (`> 200` => `> 2 s`) while target output is running before
/// emitting the non-blocking TCC `kTCCServiceAudioCapture` permission hint.
#[cfg(any(target_os = "macos", test))]
pub(crate) const SILENT_ZERO_FRAME_THRESHOLD: u32 = 200;

#[cfg(target_os = "macos")]
const FRAME_CHANNEL_CAPACITY: usize = 16;

#[cfg(target_os = "macos")]
const RING_SLOT_COUNT: usize = 32;

#[cfg(target_os = "macos")]
const MIN_RING_SLOT_FRAMES: usize = 4_096;

#[cfg(target_os = "macos")]
const MAX_RING_SLOT_FRAMES: usize = 16_384;

#[cfg(target_os = "macos")]
const MAX_CAPTURE_CHANNELS: usize = 32;

#[cfg(target_os = "macos")]
const STALL_THRESHOLD_US: u64 = 40_000;

#[cfg(target_os = "macos")]
const INITIAL_CALLBACK_GRACE_US: u64 = 150_000;

#[cfg(target_os = "macos")]
const REBUILD_DEBOUNCE_US: u64 = 50_000;

#[cfg(target_os = "macos")]
const REBUILD_RETRY_INTERVAL_US: u64 = 75_000;

#[cfg(target_os = "macos")]
const LIVENESS_POLL_INTERVAL_US: u64 = 250_000;

#[cfg(target_os = "macos")]
const WORKER_IDLE_PARK_DURATION: std::time::Duration = std::time::Duration::from_millis(2);

#[cfg(target_os = "macos")]
const CHANNEL_BACKPRESSURE_MAX_WAIT: std::time::Duration = std::time::Duration::from_millis(500);

// ---------------------------------------------------------------------------
// Public Capture Session Contract
// ---------------------------------------------------------------------------

/// Active native macOS Core Audio Process Tap capture session.
pub struct ScreenAudioCaptureSession {
    stop: Arc<AtomicBool>,
    permission_hint: Arc<AtomicBool>,
    receiver: mpsc::Receiver<ScreenAudioPcmFrame>,
    thread: Option<JoinHandle<Result<(), ScreenAudioError>>>,
}

impl fmt::Debug for ScreenAudioCaptureSession {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ScreenAudioCaptureSession")
            .field("stopped", &self.stop.load(Ordering::Relaxed))
            .field(
                "permission_hint_pending",
                &self.permission_hint.load(Ordering::Relaxed),
            )
            .field("worker_running", &self.thread.is_some())
            .finish()
    }
}

impl ScreenAudioCaptureSession {
    /// Starts a native macOS Core Audio Process Tap capture session for `target`.
    #[cfg_attr(
        not(target_os = "macos"),
        allow(
            clippy::unused_async,
            reason = "preserves the async capture start contract shared with Linux and Windows"
        )
    )]
    pub async fn start(target: ScreenAudioCaptureTarget) -> Result<Self, ScreenAudioError> {
        #[cfg(target_os = "macos")]
        {
            macos_runtime::start_session(target).await
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = target;
            Err(ScreenAudioError::Unsupported)
        }
    }

    /// Receives the next framed 10 ms 48 kHz stereo PCM packet, or `None` when capture ends.
    pub async fn recv(&mut self) -> Option<ScreenAudioPcmFrame> {
        self.receiver.recv().await
    }

    /// Returns `true` once if silent-zero TCC-denial heuristics triggered during capture.
    pub fn take_silent_zero_permission_hint(&self) -> bool {
        self.permission_hint.swap(false, Ordering::AcqRel)
    }

    /// Stops capture and tears down Core Audio aggregate device and process tap resources.
    pub async fn stop(mut self) -> Result<(), ScreenAudioError> {
        self.stop.store(true, Ordering::Release);
        self.receiver.close();
        if let Some(thread) = self.thread.take() {
            thread.thread().unpark();
            tokio::task::spawn_blocking(move || {
                thread.join().map_err(|_| {
                    ScreenAudioError::Native("macOS screen-audio worker thread panicked".into())
                })?
            })
            .await
            .map_err(|_| {
                ScreenAudioError::Native("macOS screen-audio worker join failed".into())
            })??;
        }
        Ok(())
    }
}

impl Drop for ScreenAudioCaptureSession {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        self.receiver.close();
        if let Some(thread) = self.thread.take() {
            thread.thread().unpark();
            let _ = thread.join();
        }
    }
}

// ---------------------------------------------------------------------------
// Lock-Free Single-Producer / Single-Consumer Audio Ring Buffer (RT-Safe)
// ---------------------------------------------------------------------------

/// One pre-allocated slot in the lock-free SPSC ring connecting the HAL RT IOProc to the worker.
#[cfg(any(target_os = "macos", test))]
#[derive(Debug)]
pub(crate) struct AudioRingSlot {
    pub input_host_time: u64,
    pub input_host_time_valid: bool,
    pub now_host_time: u64,
    pub now_host_time_valid: bool,
    pub frame_count: usize,
    pub channels: usize,
    pub non_interleaved: bool,
    pub samples: Box<[f32]>,
}

#[cfg(any(target_os = "macos", test))]
impl AudioRingSlot {
    fn new(samples_per_slot: usize) -> Self {
        Self {
            input_host_time: 0,
            input_host_time_valid: false,
            now_host_time: 0,
            now_host_time_valid: false,
            frame_count: 0,
            channels: 0,
            non_interleaved: false,
            samples: vec![0.0f32; samples_per_slot].into_boxed_slice(),
        }
    }
}

#[cfg(any(target_os = "macos", test))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum RingPushOutcome {
    Pushed,
    Full,
    Rejected,
    Busy,
}

#[cfg(any(target_os = "macos", test))]
struct SpscAudioRingInner {
    slots: Box<[UnsafeCell<AudioRingSlot>]>,
    capacity: usize,
    mask: usize,
    head: AtomicUsize,
    tail: AtomicUsize,
    producer_busy: AtomicBool,
    overrun_count: AtomicU64,
    oversized_count: AtomicU64,
    format_mismatch_count: AtomicU64,
    last_callback_host_time: AtomicU64,
    callback_count: AtomicU64,
}

#[cfg(any(target_os = "macos", test))]
#[allow(
    unsafe_code,
    reason = "SPSC ring shares pre-allocated UnsafeCell slots across producer and consumer threads with Acquire/Release synchronization"
)]
// SAFETY: `SpscAudioRingInner` is only ever shared between one `SpscAudioProducer` and one
// `SpscAudioConsumer`. The producer accesses `slots[tail & mask]` exclusively while
// `tail.wrapping_sub(head) < capacity` (serialized via `producer_busy`) and publishes with
// `Ordering::Release` on `tail`. The consumer accesses `slots[head & mask]` exclusively via
// `&mut self` while `head != tail` (observed via `Ordering::Acquire` on `tail`) and releases with
// `Ordering::Release` on `head`. No slot can ever be accessed concurrently by both ends.
unsafe impl Send for SpscAudioRingInner {}

#[cfg(any(target_os = "macos", test))]
#[allow(
    unsafe_code,
    reason = "SPSC ring shares pre-allocated UnsafeCell slots across producer and consumer threads with Acquire/Release synchronization"
)]
// SAFETY: See `Send` invariant above.
unsafe impl Sync for SpscAudioRingInner {}

/// Single-producer handle owned exclusively by the Core Audio RT IOProc context.
#[cfg(any(target_os = "macos", test))]
pub(crate) struct SpscAudioProducer {
    inner: Arc<SpscAudioRingInner>,
}

/// Single-consumer handle owned exclusively by the dedicated worker OS thread.
#[cfg(any(target_os = "macos", test))]
pub(crate) struct SpscAudioConsumer {
    inner: Arc<SpscAudioRingInner>,
}

/// Construct a pre-allocated lock-free SPSC audio ring buffer.
///
/// `slot_count` is rounded up to a power of two (minimum 2).
#[cfg(any(target_os = "macos", test))]
pub(crate) fn spsc_audio_ring(
    slot_count: usize,
    samples_per_slot: usize,
) -> (SpscAudioProducer, SpscAudioConsumer) {
    let capacity = slot_count.max(2).next_power_of_two();
    let slots: Vec<UnsafeCell<AudioRingSlot>> = (0..capacity)
        .map(|_| UnsafeCell::new(AudioRingSlot::new(samples_per_slot)))
        .collect();
    let inner = Arc::new(SpscAudioRingInner {
        slots: slots.into_boxed_slice(),
        capacity,
        mask: capacity - 1,
        head: AtomicUsize::new(0),
        tail: AtomicUsize::new(0),
        producer_busy: AtomicBool::new(false),
        overrun_count: AtomicU64::new(0),
        oversized_count: AtomicU64::new(0),
        format_mismatch_count: AtomicU64::new(0),
        last_callback_host_time: AtomicU64::new(0),
        callback_count: AtomicU64::new(0),
    });
    (
        SpscAudioProducer {
            inner: Arc::clone(&inner),
        },
        SpscAudioConsumer { inner },
    )
}

#[cfg(any(target_os = "macos", test))]
impl SpscAudioProducer {
    /// Record that the HAL RT IOProc fired (lock-free, allocation-free).
    pub(crate) fn record_callback(&self, host_time: u64) {
        if host_time != 0 {
            self.inner
                .last_callback_host_time
                .store(host_time, Ordering::Relaxed);
        }
        self.inner.callback_count.fetch_add(1, Ordering::Release);
    }

    pub(crate) fn record_oversized(&self) {
        self.inner.oversized_count.fetch_add(1, Ordering::Relaxed);
    }

    pub(crate) fn record_format_mismatch(&self) {
        self.inner
            .format_mismatch_count
            .fetch_add(1, Ordering::Relaxed);
    }

    /// Attempt to write into the next free ring slot without allocating or blocking.
    ///
    /// `writer` returns `true` to publish the slot, or `false` to leave `tail` unchanged.
    #[allow(
        unsafe_code,
        reason = "Accesses exclusively owned producer slot inside lock-free SPSC ring buffer"
    )]
    pub(crate) fn try_push_with(
        &self,
        writer: impl FnOnce(&mut AudioRingSlot) -> bool,
    ) -> RingPushOutcome {
        if self
            .inner
            .producer_busy
            .compare_exchange(false, true, Ordering::Acquire, Ordering::Relaxed)
            .is_err()
        {
            return RingPushOutcome::Busy;
        }

        let head = self.inner.head.load(Ordering::Acquire);
        let tail = self.inner.tail.load(Ordering::Relaxed);
        if tail.wrapping_sub(head) >= self.inner.capacity {
            self.inner.overrun_count.fetch_add(1, Ordering::Relaxed);
            self.inner.producer_busy.store(false, Ordering::Release);
            return RingPushOutcome::Full;
        }

        let index = tail & self.inner.mask;
        let committed = {
            // SAFETY: `producer_busy` prevents concurrent producer access, and `tail - head < capacity`
            // (with `Acquire` on `head`) guarantees the consumer has finished reading `slots[index]`
            // and will not read it again until `tail` is incremented with `Ordering::Release` below.
            let slot = unsafe { &mut *self.inner.slots[index].get() };
            writer(slot)
        };

        if committed {
            self.inner
                .tail
                .store(tail.wrapping_add(1), Ordering::Release);
            self.inner.producer_busy.store(false, Ordering::Release);
            RingPushOutcome::Pushed
        } else {
            self.inner.producer_busy.store(false, Ordering::Release);
            RingPushOutcome::Rejected
        }
    }
}

#[cfg(any(target_os = "macos", test))]
impl SpscAudioConsumer {
    /// Returns `true` when at least one published slot is ready to be popped.
    pub(crate) fn has_pending(&self) -> bool {
        let head = self.inner.head.load(Ordering::Relaxed);
        let tail = self.inner.tail.load(Ordering::Acquire);
        head != tail
    }

    /// Pop the next published slot and pass an immutable view to `reader`.
    #[allow(
        unsafe_code,
        reason = "Accesses exclusively owned consumer slot inside lock-free SPSC ring buffer"
    )]
    pub(crate) fn try_pop_with<R>(
        &mut self,
        reader: impl FnOnce(&AudioRingSlot) -> R,
    ) -> Option<R> {
        let head = self.inner.head.load(Ordering::Relaxed);
        let tail = self.inner.tail.load(Ordering::Acquire);
        if head == tail {
            return None;
        }

        let index = head & self.inner.mask;
        let result = {
            // SAFETY: `&mut self` guarantees exclusive consumer ownership. `head != tail` observed with
            // `Ordering::Acquire` guarantees the producer has completed writing `slots[index]` and will
            // not overwrite it until `head` is incremented with `Ordering::Release` below.
            let slot = unsafe { &*self.inner.slots[index].get() };
            reader(slot)
        };

        self.inner
            .head
            .store(head.wrapping_add(1), Ordering::Release);
        Some(result)
    }

    pub(crate) fn overrun_count(&self) -> u64 {
        self.inner.overrun_count.load(Ordering::Relaxed)
    }

    pub(crate) fn oversized_count(&self) -> u64 {
        self.inner.oversized_count.load(Ordering::Relaxed)
    }

    pub(crate) fn format_mismatch_count(&self) -> u64 {
        self.inner.format_mismatch_count.load(Ordering::Relaxed)
    }

    pub(crate) fn callback_count(&self) -> u64 {
        self.inner.callback_count.load(Ordering::Acquire)
    }
}

// ---------------------------------------------------------------------------
// Latency-Adjusted Capture Timestamp Helpers (Cross-Platform Pure Rust)
// ---------------------------------------------------------------------------

/// Convert `frames` at `sample_rate_hz` into nearest whole microseconds.
#[cfg(any(target_os = "macos", test))]
pub(crate) fn frames_to_us(frames: u64, sample_rate_hz: f64) -> u64 {
    if !sample_rate_hz.is_finite() || sample_rate_hz <= 0.0 || frames == 0 {
        return 0;
    }
    let micros = ((frames as f64) * 1_000_000.0 / sample_rate_hz).round();
    if !micros.is_finite() || micros <= 0.0 {
        0
    } else if micros >= u64::MAX as f64 {
        u64::MAX
    } else {
        micros as u64
    }
}

/// Convert `frames` at `sample_rate_hz` into nearest whole nanoseconds.
#[cfg(target_os = "macos")]
pub(crate) fn frames_to_ns(frames: u64, sample_rate_hz: f64) -> u64 {
    if !sample_rate_hz.is_finite() || sample_rate_hz <= 0.0 || frames == 0 {
        return 0;
    }
    let nanos = ((frames as f64) * 1_000_000_000.0 / sample_rate_hz).round();
    if !nanos.is_finite() || nanos <= 0.0 {
        0
    } else if nanos >= u64::MAX as f64 {
        u64::MAX
    } else {
        nanos as u64
    }
}

/// Select raw acquisition host ticks from Core Audio's `inInputTime` and `inNow` timestamps.
///
/// Prefers `inInputTime.mHostTime` when `HostTimeValid` is set; falls back to
/// `inNow.mHostTime.saturating_sub(buffer_duration_ticks)` (or `fallback_host_time`) otherwise.
#[cfg(any(target_os = "macos", test))]
pub(crate) fn select_acquisition_host_time(
    input_host_time: Option<u64>,
    now_host_time: Option<u64>,
    fallback_host_time: u64,
    buffer_duration_ticks: u64,
) -> u64 {
    if let Some(ts) = input_host_time
        && ts != 0
    {
        return ts;
    }
    if let Some(now) = now_host_time
        && now != 0
    {
        return now.saturating_sub(buffer_duration_ticks);
    }
    fallback_host_time.saturating_sub(buffer_duration_ticks)
}

/// Compute latency-adjusted `capture_timestamp_us` on the macOS host monotonic clock.
///
/// Subtracts `kAudioDevicePropertyLatency` (input scope) + `kAudioStreamPropertyLatency` (input
/// stream) + `converter_latency_us`. Deliberately does **not** double-subtract
/// `kAudioDevicePropertySafetyOffset`, which is already reflected in `inNow - inInputTime`.
#[cfg(any(target_os = "macos", test))]
pub(crate) fn compute_capture_timestamp_us(
    acquisition_host_us: u64,
    input_sample_rate_hz: f64,
    device_input_latency_frames: u32,
    stream_input_latency_frames: u32,
    converter_latency_us: u64,
) -> u64 {
    let total_hal_latency_frames = u64::from(device_input_latency_frames)
        .saturating_add(u64::from(stream_input_latency_frames));
    let hal_latency_us = frames_to_us(total_hal_latency_frames, input_sample_rate_hz);
    let total_latency_us = hal_latency_us.saturating_add(converter_latency_us);
    acquisition_host_us.saturating_sub(total_latency_us)
}

// ---------------------------------------------------------------------------
// Silent-Zero TCC-Denial Heuristic Detector (Cross-Platform Pure Rust)
// ---------------------------------------------------------------------------

/// Detects sustained exact-digital-zero frames while target processes report `IsRunningOutput == 1`
/// (the observable signature of denied `kTCCServiceAudioCapture` on macOS).
#[cfg(any(target_os = "macos", test))]
#[derive(Clone, Debug, Default)]
pub(crate) struct SilentZeroDetector {
    consecutive_zero_frames: u32,
    episode_hint_emitted: bool,
}

#[cfg(any(target_os = "macos", test))]
impl SilentZeroDetector {
    pub(crate) const fn new() -> Self {
        Self {
            consecutive_zero_frames: 0,
            episode_hint_emitted: false,
        }
    }

    pub(crate) fn reset(&mut self) {
        self.consecutive_zero_frames = 0;
        self.episode_hint_emitted = false;
    }

    /// Observe one emitted live 10 ms frame and return `true` once per episode when more than
    /// [`SILENT_ZERO_FRAME_THRESHOLD`] (`200`) consecutive frames are exact zeros while target
    /// output is actively running.
    pub(crate) fn observe_frame(
        &mut self,
        samples: &[i16],
        target_is_running_output: bool,
    ) -> bool {
        if !target_is_running_output {
            self.reset();
            return false;
        }
        if samples.iter().all(|&sample| sample == 0) {
            self.consecutive_zero_frames = self.consecutive_zero_frames.saturating_add(1);
            if self.consecutive_zero_frames > SILENT_ZERO_FRAME_THRESHOLD
                && !self.episode_hint_emitted
            {
                self.episode_hint_emitted = true;
                return true;
            }
            false
        } else {
            self.reset();
            false
        }
    }
}

// ---------------------------------------------------------------------------
// Stream Framing, Crossfade & Silence-Bridge State Machine (Cross-Platform)
// ---------------------------------------------------------------------------

#[cfg(any(target_os = "macos", test))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum CaptureStreamMode {
    /// Actively receiving and framing live PCM from the Core Audio tap.
    Active,
    /// Idle `TargetIdentity::App` with zero Core Audio process objects (unbounded silence bridge).
    PendingApp,
    /// Seamless HAL device/rate-switch or stall rebuild (bounded 2,000 ms silence bridge).
    Rebuilding,
    /// New tap pipeline started; waiting for the first valid live buffer to align and fade in.
    AwaitingRejoin,
}

/// Pure-Rust stream state machine owning [`ScreenAudioFramer`], [`HostClockSilenceBridge`], and
/// [`StereoFadeState`] transitions so all continuity invariants are unit-testable cross-platform.
#[cfg(any(target_os = "macos", test))]
pub(crate) struct CaptureStreamProcessor {
    framer: ScreenAudioFramer,
    bridge: HostClockSilenceBridge,
    mode: CaptureStreamMode,
    active_fade: Option<StereoFadeState>,
    last_sample_pair: (i16, i16),
    last_emitted_timestamp_us: Option<u64>,
    align_scratch: Vec<i16>,
}

#[cfg(any(target_os = "macos", test))]
impl CaptureStreamProcessor {
    pub(crate) fn new_active() -> Self {
        Self {
            framer: ScreenAudioFramer::new(),
            bridge: HostClockSilenceBridge::new(SCREEN_AUDIO_DEFAULT_REBUILD_BUDGET_US),
            mode: CaptureStreamMode::Active,
            active_fade: None,
            last_sample_pair: (0, 0),
            last_emitted_timestamp_us: None,
            align_scratch: Vec::with_capacity(SCREEN_AUDIO_FRAME_INTERLEAVED_SAMPLES * 2),
        }
    }

    pub(crate) fn new_pending_app(now_host_us: u64) -> Self {
        let mut processor = Self::new_active();
        processor.bridge.enter_standby_bridge(now_host_us);
        processor.mode = CaptureStreamMode::PendingApp;
        processor
    }

    pub(crate) const fn mode(&self) -> CaptureStreamMode {
        self.mode
    }

    pub(crate) const fn next_silence_deadline_us(&self) -> Option<u64> {
        if matches!(self.mode, CaptureStreamMode::Active) {
            None
        } else {
            self.bridge.target_us()
        }
    }

    /// Transition cleanly into `PendingApp` standby, applying a 5 ms fade-out tail if live audio
    /// was active and starting an unbounded silence bridge.
    pub(crate) fn enter_pending_app(
        &mut self,
        now_host_us: u64,
    ) -> Result<Vec<ScreenAudioPcmFrame>, ScreenAudioError> {
        let mut out = Vec::new();
        if self.mode == CaptureStreamMode::Active {
            self.flush_fade_out_tail(now_host_us, &mut out)?;
        }
        self.framer.reset_pending();
        self.active_fade = None;
        self.bridge.enter_standby_bridge(now_host_us);
        self.mode = CaptureStreamMode::PendingApp;
        Ok(out)
    }

    /// Transition cleanly into bounded `Rebuilding` (2,000 ms budget), applying a 5 ms fade-out
    /// tail if live audio was active.
    pub(crate) fn enter_rebuilding(
        &mut self,
        now_host_us: u64,
    ) -> Result<Vec<ScreenAudioPcmFrame>, ScreenAudioError> {
        let mut out = Vec::new();
        if self.mode == CaptureStreamMode::Active {
            self.flush_fade_out_tail(now_host_us, &mut out)?;
        }
        self.framer.reset_pending();
        self.active_fade = None;
        if !self.bridge.is_in_bridge() || self.mode == CaptureStreamMode::PendingApp {
            self.bridge.enter_bridge(now_host_us);
        }
        self.mode = CaptureStreamMode::Rebuilding;
        Ok(out)
    }

    /// Mark that a fresh tap pipeline has started after `PendingApp` or `Rebuilding`.
    ///
    /// Keeps the silence bridge active until the first valid live PCM chunk arrives and aligns.
    pub(crate) fn mark_pipeline_started_for_rejoin(&mut self) {
        if matches!(
            self.mode,
            CaptureStreamMode::PendingApp | CaptureStreamMode::Rebuilding
        ) {
            self.mode = CaptureStreamMode::AwaitingRejoin;
        }
    }

    /// Emit all zero-filled 10 ms bridge silence packets due at `now_host_us`.
    pub(crate) fn poll_bridge_silence(
        &mut self,
        now_host_us: u64,
    ) -> Result<Vec<ScreenAudioPcmFrame>, ScreenAudioError> {
        if self.mode == CaptureStreamMode::Active {
            return Ok(Vec::new());
        }
        let packets = self
            .bridge
            .poll_silence_frames(now_host_us, self.framer.next_sequence_mut())
            .map_err(map_bridge_error)?;
        let mut out = Vec::with_capacity(packets.len());
        for packet in packets {
            out.push(self.finalize_bridge_packet(packet));
        }
        Ok(out)
    }

    /// Push converted 48 kHz stereo interleaved `i16` live PCM at `live_host_us`.
    ///
    /// When rejoining from `AwaitingRejoin`, aligns sample phase against `bridge.target_us()`,
    /// discards overlap or zero-pads sub-frame gaps, applies a 5 ms raised-cosine fade-in, and
    /// transitions seamlessly back to `Active`.
    pub(crate) fn push_live_pcm(
        &mut self,
        samples: &mut [i16],
        live_host_us: u64,
    ) -> Result<Vec<ScreenAudioPcmFrame>, ScreenAudioError> {
        if samples.is_empty() {
            return Ok(Vec::new());
        }
        let mut out = Vec::new();

        if self.mode == CaptureStreamMode::AwaitingRejoin {
            // Emit any whole 10 ms silence packets strictly before `live_host_us` so the rejoin
            // zero-pad stays sub-frame (< 10 ms) and never allocates large padding buffers.
            let catchup_us = live_host_us.saturating_sub(SCREEN_AUDIO_FRAME_DURATION_US);
            if self
                .bridge
                .target_us()
                .is_some_and(|target_us| catchup_us >= target_us)
            {
                let silence = self
                    .bridge
                    .poll_silence_frames(catchup_us, self.framer.next_sequence_mut())
                    .map_err(map_bridge_error)?;
                for packet in silence {
                    out.push(self.finalize_bridge_packet(packet));
                }
            }

            let alignment = self.bridge.compute_rejoin_alignment(live_host_us);
            let discard_samples = alignment.discard_interleaved_samples();
            if discard_samples >= samples.len() {
                // Entire live chunk precedes the already-emitted bridge cursor; wait for the next.
                return Ok(out);
            }

            let live_slice = &mut samples[discard_samples..];
            let mut fade_in = StereoFadeState::standard_fade_in();
            if !fade_in.apply(live_slice) {
                self.active_fade = Some(fade_in);
            } else {
                self.active_fade = None;
            }

            let zero_pad_samples = alignment.zero_pad_interleaved_samples();
            self.align_scratch.clear();
            self.align_scratch
                .reserve(zero_pad_samples.saturating_add(live_slice.len()));
            self.align_scratch.resize(zero_pad_samples, 0_i16);
            self.align_scratch.extend_from_slice(live_slice);

            let rejoin_ts = self.bridge.target_us().unwrap_or(live_host_us);
            self.framer.reset_pending();
            self.mode = CaptureStreamMode::Active;
            if let Some(pair) = tail_sample_pair(&self.align_scratch) {
                self.last_sample_pair = pair;
            }

            let mut packets = Vec::new();
            self.framer
                .push_into(&self.align_scratch, rejoin_ts, &mut packets)
                .map_err(|_| ScreenAudioError::Discontinuity)?;
            for packet in packets {
                out.push(self.finalize_live_packet(packet));
            }
            return Ok(out);
        }

        if let Some(mut fade) = self.active_fade {
            let done = fade.apply(samples);
            self.active_fade = (!done).then_some(fade);
        }
        self.record_tail_sample(samples);

        let mut packets = Vec::new();
        self.framer
            .push_into(samples, live_host_us, &mut packets)
            .map_err(|_| ScreenAudioError::Discontinuity)?;
        for packet in packets {
            out.push(self.finalize_live_packet(packet));
        }
        Ok(out)
    }

    fn flush_fade_out_tail(
        &mut self,
        now_host_us: u64,
        out: &mut Vec<ScreenAudioPcmFrame>,
    ) -> Result<(), ScreenAudioError> {
        let pending_frames = self.framer.pending_sample_frames();
        if pending_frames == 0 && self.last_sample_pair == (0, 0) {
            return Ok(());
        }

        let frame_samples = SCREEN_AUDIO_FRAME_SAMPLES_PER_CHANNEL as usize;
        let pad_frames = if pending_frames > 0 {
            let min_total = pending_frames.saturating_add(SCREEN_AUDIO_FADE_FRAMES);
            min_total.div_ceil(frame_samples) * frame_samples - pending_frames
        } else {
            frame_samples
        };

        let channels = SCREEN_AUDIO_CHANNELS as usize;
        self.align_scratch.clear();
        self.align_scratch
            .resize(pad_frames.saturating_mul(channels), 0_i16);

        let (last_l, last_r) = self.last_sample_pair;
        let ramp_frames = pad_frames.min(SCREEN_AUDIO_FADE_FRAMES);
        for frame_idx in 0..ramp_frames {
            let offset = frame_idx * channels;
            self.align_scratch[offset] = last_l;
            self.align_scratch[offset + 1] = last_r;
        }
        let mut fade_out = StereoFadeState::standard_fade_out();
        let _ = fade_out.apply(&mut self.align_scratch);

        let tail_start_us = self
            .bridge
            .target_us()
            .unwrap_or(now_host_us)
            .saturating_add(sample_frames_to_us(pending_frames));
        let mut packets = Vec::new();
        self.framer
            .push_into(&self.align_scratch, tail_start_us, &mut packets)
            .map_err(|_| ScreenAudioError::Discontinuity)?;
        for packet in packets {
            out.push(self.finalize_live_packet(packet));
        }
        self.last_sample_pair = (0, 0);
        Ok(())
    }

    fn record_tail_sample(&mut self, samples: &[i16]) {
        if let Some(pair) = tail_sample_pair(samples) {
            self.last_sample_pair = pair;
        }
    }

    fn finalize_live_packet(&mut self, packet: FramedScreenAudioPacket) -> ScreenAudioPcmFrame {
        let (sequence, raw_ts, samples) = packet.into_parts();
        let ts = match self.last_emitted_timestamp_us {
            Some(prev) if raw_ts <= prev => prev.saturating_add(1),
            _ => raw_ts,
        };
        self.bridge.advance_live_frame(ts);
        self.last_emitted_timestamp_us = Some(ts);
        ScreenAudioPcmFrame::new(sequence, ts, samples)
    }

    fn finalize_bridge_packet(&mut self, packet: FramedScreenAudioPacket) -> ScreenAudioPcmFrame {
        let (sequence, raw_ts, samples) = packet.into_parts();
        let ts = match self.last_emitted_timestamp_us {
            Some(prev) if raw_ts <= prev => prev.saturating_add(1),
            _ => raw_ts,
        };
        self.last_emitted_timestamp_us = Some(ts);
        self.last_sample_pair = (0, 0);
        ScreenAudioPcmFrame::new(sequence, ts, samples)
    }
}

#[cfg(any(target_os = "macos", test))]
fn tail_sample_pair(samples: &[i16]) -> Option<(i16, i16)> {
    let len = samples.len();
    (len >= 2).then(|| (samples[len - 2], samples[len - 1]))
}

#[cfg(any(target_os = "macos", test))]
fn map_bridge_error(err: SilenceBridgeError) -> ScreenAudioError {
    match err {
        SilenceBridgeError::BudgetExceeded
        | SilenceBridgeError::InvalidSequence
        | SilenceBridgeError::SequenceExhausted
        | SilenceBridgeError::NotInBridge => ScreenAudioError::Discontinuity,
    }
}

// ---------------------------------------------------------------------------
// macOS Core Audio Process Tap Runtime Engine
// ---------------------------------------------------------------------------

#[cfg(target_os = "macos")]
mod macos_runtime {
    use std::ffi::c_void;
    use std::mem::size_of;
    use std::ptr::{self, NonNull};
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
    use std::thread::{self, Thread};
    use std::time::{Duration, Instant};

    use dispatch2::{DispatchQueue, DispatchRetained};
    use objc2::rc::Retained;
    use objc2_core_audio::{
        AudioDeviceIOProcID, AudioObjectID, kAudioDevicePropertyBufferFrameSize,
        kAudioDevicePropertyDeviceIsAlive, kAudioDevicePropertyIOStoppedAbnormally,
        kAudioDevicePropertyNominalSampleRate, kAudioHardwarePropertyDefaultOutputDevice,
        kAudioHardwarePropertyProcessObjectList, kAudioHardwarePropertyServiceRestarted,
        kAudioObjectPropertyScopeGlobal, kAudioObjectSystemObject, kAudioTapPropertyFormat,
    };
    use objc2_core_audio_types::{
        AudioBuffer, AudioBufferList, AudioStreamBasicDescription, AudioTimeStamp,
        AudioTimeStampFlags, kAudioFormatFlagIsNonInterleaved,
    };
    use objc2_foundation::NSUUID;
    use tokio::sync::{mpsc, oneshot};

    use super::{
        CHANNEL_BACKPRESSURE_MAX_WAIT, CaptureStreamMode, CaptureStreamProcessor,
        FRAME_CHANNEL_CAPACITY, INITIAL_CALLBACK_GRACE_US, LIVENESS_POLL_INTERVAL_US,
        MAX_CAPTURE_CHANNELS, MAX_RING_SLOT_FRAMES, MIN_RING_SLOT_FRAMES, REBUILD_DEBOUNCE_US,
        REBUILD_RETRY_INTERVAL_US, RING_SLOT_COUNT, STALL_THRESHOLD_US, ScreenAudioCaptureSession,
        SilentZeroDetector, SpscAudioConsumer, SpscAudioProducer, WORKER_IDLE_PARK_DURATION,
        compute_capture_timestamp_us, frames_to_ns, frames_to_us, select_acquisition_host_time,
        spsc_audio_ring,
    };
    use crate::converter::AudioFormatConverter;
    use crate::ffi::{self, OSStatus, PropertyListenerGuard, TapDescriptionSpec};
    use crate::process_tree::{
        AudioProcessObject, LiveProcessLookup, ProcessIdentity, ProcessLookup,
        TUNGSTN_BUNDLE_ID_PREFIX, can_use_bundle_id_exclusion, is_in_tungstn_tree,
        is_process_alive, query_core_audio_process_objects, query_current_tungstn_tree,
        query_running_applications, resolve_excluded_audio_objects,
        resolve_target_app_audio_objects,
    };
    use crate::{ScreenAudioCaptureTarget, ScreenAudioError, ScreenAudioPcmFrame, TargetIdentity};

    const HAL_EVENT_PROCESS_LIST: u32 = 1 << 0;
    const HAL_EVENT_DEFAULT_OUTPUT: u32 = 1 << 1;
    const HAL_EVENT_SERVICE_RESTARTED: u32 = 1 << 2;
    const HAL_EVENT_TAP_FORMAT: u32 = 1 << 3;
    const HAL_EVENT_DEVICE_RATE: u32 = 1 << 4;
    const HAL_EVENT_DEVICE_DEAD: u32 = 1 << 5;
    const HAL_EVENT_IO_STOPPED_ABNORMALLY: u32 = 1 << 6;
    const HAL_EVENT_BUFFER_SIZE: u32 = 1 << 7;

    const HAL_EVENT_REBUILD_MASK: u32 = HAL_EVENT_DEFAULT_OUTPUT
        | HAL_EVENT_TAP_FORMAT
        | HAL_EVENT_DEVICE_RATE
        | HAL_EVENT_DEVICE_DEAD
        | HAL_EVENT_IO_STOPPED_ABNORMALLY
        | HAL_EVENT_BUFFER_SIZE;

    #[derive(Clone)]
    struct HalEventSink {
        flags: Arc<AtomicU32>,
        worker_thread: Thread,
    }

    impl HalEventSink {
        fn new(worker_thread: Thread) -> Self {
            Self {
                flags: Arc::new(AtomicU32::new(0)),
                worker_thread,
            }
        }

        fn signal(&self, bit: u32) {
            self.flags.fetch_or(bit, Ordering::Release);
            self.worker_thread.unpark();
        }

        fn take_flags(&self) -> u32 {
            self.flags.swap(0, Ordering::AcqRel)
        }
    }

    /// Context passed via `inClientData` to the Core Audio HAL RT IOProc.
    struct IoProcContext {
        producer: SpscAudioProducer,
        channels: usize,
        non_interleaved: bool,
    }

    /// Core Audio HAL RT IOProc callback (C function pointer).
    ///
    /// Strictly real-time safe: zero heap allocations, zero blocking locks, zero syscalls,
    /// zero Objective-C messaging, zero logging, and zero unwinding panics.
    #[allow(
        unsafe_code,
        reason = "Core Audio HAL RT IOProc callback reading AudioBufferList and AudioTimeStamp pointers"
    )]
    unsafe extern "C-unwind" fn hal_io_proc(
        _in_device: AudioObjectID,
        in_now: NonNull<AudioTimeStamp>,
        in_input_data: NonNull<AudioBufferList>,
        in_input_time: NonNull<AudioTimeStamp>,
        _out_output_data: NonNull<AudioBufferList>,
        _in_output_time: NonNull<AudioTimeStamp>,
        in_client_data: *mut c_void,
    ) -> OSStatus {
        if in_client_data.is_null() {
            return 0;
        }

        // SAFETY: `in_client_data` points to an `IoProcContext` kept alive until after both
        // `AudioDeviceStop` and `AudioDeviceDestroyIOProcID` return in `OwnedIoProc::drop`.
        let ctx = unsafe { &*in_client_data.cast::<IoProcContext>() };
        // SAFETY: Core Audio passes valid `AudioTimeStamp` pointers for `in_now` and `in_input_time`.
        let now_time = unsafe { *in_now.as_ptr() };
        // SAFETY: See above.
        let input_time = unsafe { *in_input_time.as_ptr() };

        let now_valid =
            now_time.mFlags.contains(AudioTimeStampFlags::HostTimeValid) && now_time.mHostTime != 0;
        let input_valid = input_time
            .mFlags
            .contains(AudioTimeStampFlags::HostTimeValid)
            && input_time.mHostTime != 0;

        let callback_host_time = if now_valid {
            now_time.mHostTime
        } else if input_valid {
            input_time.mHostTime
        } else {
            0
        };
        ctx.producer.record_callback(callback_host_time);

        // SAFETY: `in_input_data` is a valid Core Audio `AudioBufferList` whose trailing `mBuffers`
        // flexible array contains `mNumberBuffers` initialized `AudioBuffer` structs.
        let buffers = unsafe {
            let count = (*in_input_data.as_ptr()).mNumberBuffers as usize;
            if count == 0 {
                return 0;
            }
            let first = ptr::addr_of!((*in_input_data.as_ptr()).mBuffers).cast::<AudioBuffer>();
            std::slice::from_raw_parts(first, count)
        };

        let (frames, total_samples) = if ctx.non_interleaved {
            if buffers.len() != ctx.channels {
                ctx.producer.record_format_mismatch();
                return 0;
            }
            let Some(first_buf) = buffers.first() else {
                return 0;
            };
            let byte_len = first_buf.mDataByteSize as usize;
            if byte_len == 0 || !byte_len.is_multiple_of(size_of::<f32>()) {
                return 0;
            }
            if buffers.iter().any(|b| b.mDataByteSize as usize != byte_len) {
                ctx.producer.record_format_mismatch();
                return 0;
            }
            let frame_count = byte_len / size_of::<f32>();
            (frame_count, frame_count.saturating_mul(ctx.channels))
        } else {
            let Some(first_buf) = buffers.first() else {
                return 0;
            };
            let byte_len = first_buf.mDataByteSize as usize;
            let bytes_per_frame = ctx.channels.saturating_mul(size_of::<f32>());
            if bytes_per_frame == 0 || byte_len == 0 || !byte_len.is_multiple_of(bytes_per_frame) {
                return 0;
            }
            let frame_count = byte_len / bytes_per_frame;
            (frame_count, frame_count.saturating_mul(ctx.channels))
        };

        if frames == 0 || total_samples == 0 {
            return 0;
        }

        let _ = ctx.producer.try_push_with(|slot| {
            if total_samples > slot.samples.len() {
                ctx.producer.record_oversized();
                return false;
            }

            if ctx.non_interleaved {
                let plane_bytes = frames.saturating_mul(size_of::<f32>());
                for (ch, buf) in buffers.iter().enumerate().take(ctx.channels) {
                    let dst_start = ch.saturating_mul(frames);
                    let dst_end = dst_start.saturating_add(frames);
                    let Some(dst_slice) = slot.samples.get_mut(dst_start..dst_end) else {
                        return false;
                    };
                    if buf.mData.is_null() {
                        dst_slice.fill(0.0);
                    } else {
                        // SAFETY: `buf.mData` is non-null and valid for `plane_bytes` per Core Audio
                        // IOProc contract; `dst_slice` has length `frames` `f32`s (`plane_bytes`).
                        // Copying as bytes avoids any alignment assumptions on `buf.mData`.
                        unsafe {
                            ptr::copy_nonoverlapping(
                                buf.mData.cast::<u8>(),
                                dst_slice.as_mut_ptr().cast::<u8>(),
                                plane_bytes,
                            );
                        }
                    }
                }
            } else {
                let Some(first_buf) = buffers.first() else {
                    return false;
                };
                let Some(dst_slice) = slot.samples.get_mut(..total_samples) else {
                    return false;
                };
                if first_buf.mData.is_null() {
                    dst_slice.fill(0.0);
                } else {
                    let copy_bytes = total_samples.saturating_mul(size_of::<f32>());
                    // SAFETY: `first_buf.mData` is non-null and valid for `copy_bytes`; `dst_slice`
                    // has length `total_samples` `f32`s (`copy_bytes`). Byte copy is alignment-safe.
                    unsafe {
                        ptr::copy_nonoverlapping(
                            first_buf.mData.cast::<u8>(),
                            dst_slice.as_mut_ptr().cast::<u8>(),
                            copy_bytes,
                        );
                    }
                }
            }

            slot.input_host_time = input_time.mHostTime;
            slot.input_host_time_valid = input_valid;
            slot.now_host_time = now_time.mHostTime;
            slot.now_host_time_valid = now_valid;
            slot.frame_count = frames;
            slot.channels = ctx.channels;
            slot.non_interleaved = ctx.non_interleaved;
            true
        });

        0
    }

    // -----------------------------------------------------------------------
    // Deterministic RAII Core Audio Resource Guards
    // -----------------------------------------------------------------------

    struct OwnedProcessTap {
        tap_id: AudioObjectID,
        tap_uid: String,
        tap_uuid: Retained<NSUUID>,
    }

    impl Drop for OwnedProcessTap {
        fn drop(&mut self) {
            let status = ffi::destroy_process_tap(self.tap_id);
            if status != 0 {
                tracing::debug!(
                    tap_id = self.tap_id,
                    status = %ffi::format_os_status(status),
                    "AudioHardwareDestroyProcessTap returned non-zero during teardown"
                );
            }
        }
    }

    struct OwnedAggregateDevice {
        device_id: AudioObjectID,
    }

    impl Drop for OwnedAggregateDevice {
        fn drop(&mut self) {
            let status = ffi::destroy_aggregate_device(self.device_id);
            if status != 0 {
                tracing::debug!(
                    device_id = self.device_id,
                    status = %ffi::format_os_status(status),
                    "AudioHardwareDestroyAggregateDevice returned non-zero during teardown"
                );
            }
        }
    }

    struct OwnedIoProc {
        device_id: AudioObjectID,
        proc_id: AudioDeviceIOProcID,
        started: bool,
        ctx_ptr: NonNull<IoProcContext>,
    }

    impl OwnedIoProc {
        #[allow(
            unsafe_code,
            reason = "Transfers boxed IoProcContext raw pointer to Core Audio AudioDeviceCreateIOProcID"
        )]
        fn create(device_id: AudioObjectID, ctx: IoProcContext) -> Result<Self, ScreenAudioError> {
            let raw_ctx = Box::into_raw(Box::new(ctx));
            let Some(ctx_ptr) = NonNull::new(raw_ctx) else {
                return Err(ScreenAudioError::Native(
                    "failed allocating IOProc context".into(),
                ));
            };
            // SAFETY: `ctx_ptr` remains valid and owned by `OwnedIoProc` until after both
            // `AudioDeviceStop` and `AudioDeviceDestroyIOProcID` return in `Drop`.
            match unsafe {
                ffi::create_io_proc_id(device_id, Some(hal_io_proc), ctx_ptr.as_ptr().cast())
            } {
                Ok(proc_id) => Ok(Self {
                    device_id,
                    proc_id,
                    started: false,
                    ctx_ptr,
                }),
                Err(err) => {
                    // SAFETY: Registration failed so Core Audio does not retain `ctx_ptr`.
                    unsafe { drop(Box::from_raw(ctx_ptr.as_ptr())) };
                    Err(err)
                }
            }
        }

        fn start(&mut self) -> Result<(), ScreenAudioError> {
            ffi::start_audio_device(self.device_id, self.proc_id)?;
            self.started = true;
            Ok(())
        }
    }

    impl Drop for OwnedIoProc {
        #[allow(
            unsafe_code,
            reason = "Reclaims boxed IoProcContext only after AudioDeviceStop and AudioDeviceDestroyIOProcID complete"
        )]
        fn drop(&mut self) {
            if self.started {
                let stop_status = ffi::stop_audio_device(self.device_id, self.proc_id);
                if stop_status != 0 {
                    tracing::debug!(
                        device_id = self.device_id,
                        status = %ffi::format_os_status(stop_status),
                        "AudioDeviceStop returned non-zero during teardown"
                    );
                }
                self.started = false;
            }
            let destroy_status = ffi::destroy_io_proc_id(self.device_id, self.proc_id);
            if destroy_status != 0 {
                tracing::debug!(
                    device_id = self.device_id,
                    status = %ffi::format_os_status(destroy_status),
                    "AudioDeviceDestroyIOProcID returned non-zero during teardown"
                );
            }
            // SAFETY: Both `AudioDeviceStop` and `AudioDeviceDestroyIOProcID` have returned, so
            // Core Audio cannot invoke `hal_io_proc` again. Reclaim the `Box<IoProcContext>` once.
            unsafe { drop(Box::from_raw(self.ctx_ptr.as_ptr())) };
        }
    }

    /// Live Core Audio Process Tap + Aggregate Device + IOProc pipeline.
    ///
    /// **CRITICAL FIELD ORDER:** Rust drops struct fields in declaration order. Keeping `_listeners`
    /// -> `_io_proc` -> `aggregate_device` -> `process_tap` enforces strict reverse teardown order:
    /// 1. Remove tap & aggregate property listeners
    /// 2. `AudioDeviceStop` + `AudioDeviceDestroyIOProcID` + free `IoProcContext`
    /// 3. `AudioHardwareDestroyAggregateDevice`
    /// 4. `AudioHardwareDestroyProcessTap`
    struct ActiveTapPipeline {
        _listeners: Vec<PropertyListenerGuard>,
        _io_proc: OwnedIoProc,
        aggregate_device: OwnedAggregateDevice,
        process_tap: OwnedProcessTap,

        consumer: SpscAudioConsumer,
        converter: AudioFormatConverter,
        input_asbd: AudioStreamBasicDescription,
        device_input_latency_frames: u32,
        stream_input_latency_frames: u32,
        buffer_duration_us: u64,
        last_audio_host_us: u64,
        last_overruns: u64,
        last_oversized: u64,
        last_format_mismatch: u64,
        current_object_ids: Vec<AudioObjectID>,
    }

    impl ActiveTapPipeline {
        fn create(
            spec: &TapDescriptionSpec<'_>,
            hal_queue: &DispatchRetained<DispatchQueue>,
            event_sink: &HalEventSink,
        ) -> Result<Self, ScreenAudioError> {
            let object_ids = spec.object_ids().to_vec();
            let created_tap = ffi::create_process_tap(spec)?;
            let process_tap = OwnedProcessTap {
                tap_id: created_tap.tap_id,
                tap_uid: created_tap.tap_uid,
                tap_uuid: created_tap.tap_uuid,
            };

            let agg_id = ffi::create_tap_aggregate_device(&process_tap.tap_uid)?;
            let aggregate_device = OwnedAggregateDevice { device_id: agg_id };

            let input_asbd = resolve_pipeline_input_asbd(process_tap.tap_id, agg_id)?;
            let converter = AudioFormatConverter::new(input_asbd)?;

            let channels = usize::try_from(input_asbd.mChannelsPerFrame)
                .ok()
                .filter(|&c| (1..=MAX_CAPTURE_CHANNELS).contains(&c))
                .ok_or_else(|| {
                    ScreenAudioError::Native(format!(
                        "unsupported tap channel count {}",
                        input_asbd.mChannelsPerFrame
                    ))
                })?;
            let non_interleaved = (input_asbd.mFormatFlags & kAudioFormatFlagIsNonInterleaved) != 0;

            let buffer_frames = ffi::query_device_buffer_frame_size(agg_id).unwrap_or(512);
            let slot_frames = (buffer_frames as usize)
                .saturating_mul(2)
                .clamp(MIN_RING_SLOT_FRAMES, MAX_RING_SLOT_FRAMES);
            let samples_per_slot = slot_frames.saturating_mul(channels);
            let (producer, consumer) = spsc_audio_ring(RING_SLOT_COUNT, samples_per_slot);

            let device_input_latency_frames = ffi::query_device_input_latency_frames(agg_id);
            let stream_input_latency_frames = ffi::query_device_input_stream_latency_frames(agg_id);
            let buffer_duration_us = frames_to_us(u64::from(buffer_frames), input_asbd.mSampleRate);

            // Register tap and aggregate device property listeners BEFORE starting IOProc.
            let listeners =
                register_pipeline_listeners(process_tap.tap_id, agg_id, hal_queue, event_sink)?;

            let mut io_proc = OwnedIoProc::create(
                agg_id,
                IoProcContext {
                    producer,
                    channels,
                    non_interleaved,
                },
            )?;
            io_proc.start()?;

            let started_at = ffi::current_host_time_us();
            tracing::debug!(
                tap_id = process_tap.tap_id,
                agg_id,
                sample_rate = input_asbd.mSampleRate,
                channels,
                non_interleaved,
                buffer_frames,
                device_input_latency_frames,
                stream_input_latency_frames,
                converter_latency_us = converter.latency_us(),
                object_count = object_ids.len(),
                "started Core Audio process tap pipeline"
            );

            Ok(Self {
                _listeners: listeners,
                _io_proc: io_proc,
                aggregate_device,
                process_tap,
                consumer,
                converter,
                input_asbd,
                device_input_latency_frames,
                stream_input_latency_frames,
                buffer_duration_us,
                last_audio_host_us: started_at,
                last_overruns: 0,
                last_oversized: 0,
                last_format_mismatch: 0,
                current_object_ids: object_ids,
            })
        }
    }

    fn resolve_pipeline_input_asbd(
        tap_id: AudioObjectID,
        agg_id: AudioObjectID,
    ) -> Result<AudioStreamBasicDescription, ScreenAudioError> {
        let mut asbd = match ffi::query_device_input_stream_format(agg_id) {
            Some(stream_asbd)
                if stream_asbd.mSampleRate.is_finite()
                    && stream_asbd.mSampleRate > 0.0
                    && stream_asbd.mChannelsPerFrame > 0 =>
            {
                stream_asbd
            }
            _ => ffi::query_tap_format(tap_id)?,
        };
        if !asbd.mSampleRate.is_finite() || asbd.mSampleRate <= 0.0 {
            if let Some(nominal_rate) = ffi::query_device_nominal_sample_rate(agg_id) {
                asbd.mSampleRate = nominal_rate;
            } else {
                return Err(ScreenAudioError::Native(
                    "Core Audio tap reported zero sample rate".into(),
                ));
            }
        }
        Ok(asbd)
    }

    fn register_pipeline_listeners(
        tap_id: AudioObjectID,
        agg_id: AudioObjectID,
        queue: &DispatchRetained<DispatchQueue>,
        sink: &HalEventSink,
    ) -> Result<Vec<PropertyListenerGuard>, ScreenAudioError> {
        let specs: &[(AudioObjectID, u32, u32)] = &[
            (tap_id, kAudioTapPropertyFormat, HAL_EVENT_TAP_FORMAT),
            (
                agg_id,
                kAudioDevicePropertyNominalSampleRate,
                HAL_EVENT_DEVICE_RATE,
            ),
            (
                agg_id,
                kAudioDevicePropertyDeviceIsAlive,
                HAL_EVENT_DEVICE_DEAD,
            ),
            (
                agg_id,
                kAudioDevicePropertyIOStoppedAbnormally,
                HAL_EVENT_IO_STOPPED_ABNORMALLY,
            ),
            (
                agg_id,
                kAudioDevicePropertyBufferFrameSize,
                HAL_EVENT_BUFFER_SIZE,
            ),
        ];

        let mut guards = Vec::with_capacity(specs.len());
        for &(object_id, selector, event_bit) in specs {
            let sink_clone = sink.clone();
            guards.push(PropertyListenerGuard::register(
                object_id,
                selector,
                kAudioObjectPropertyScopeGlobal,
                queue,
                move || sink_clone.signal(event_bit),
            )?);
        }
        Ok(guards)
    }

    fn register_system_listeners(
        queue: &DispatchRetained<DispatchQueue>,
        sink: &HalEventSink,
    ) -> Result<Vec<PropertyListenerGuard>, ScreenAudioError> {
        let system_id = u32::try_from(kAudioObjectSystemObject)
            .map_err(|_| ScreenAudioError::Native("invalid kAudioObjectSystemObject".into()))?;
        let specs: &[(u32, u32)] = &[
            (
                kAudioHardwarePropertyProcessObjectList,
                HAL_EVENT_PROCESS_LIST,
            ),
            (
                kAudioHardwarePropertyDefaultOutputDevice,
                HAL_EVENT_DEFAULT_OUTPUT,
            ),
            (
                kAudioHardwarePropertyServiceRestarted,
                HAL_EVENT_SERVICE_RESTARTED,
            ),
        ];

        let mut guards = Vec::with_capacity(specs.len());
        for &(selector, event_bit) in specs {
            let sink_clone = sink.clone();
            guards.push(PropertyListenerGuard::register(
                system_id,
                selector,
                kAudioObjectPropertyScopeGlobal,
                queue,
                move || sink_clone.signal(event_bit),
            )?);
        }
        Ok(guards)
    }

    // -----------------------------------------------------------------------
    // Session Startup & Worker OS Thread Loop
    // -----------------------------------------------------------------------

    pub(super) async fn start_session(
        target: ScreenAudioCaptureTarget,
    ) -> Result<ScreenAudioCaptureSession, ScreenAudioError> {
        ffi::ensure_process_tap_api()?;

        let stop = Arc::new(AtomicBool::new(false));
        let permission_hint = Arc::new(AtomicBool::new(false));
        let (frame_tx, receiver) = mpsc::channel(FRAME_CHANNEL_CAPACITY);
        let (ready_tx, ready_rx) = oneshot::channel();

        let worker_stop = Arc::clone(&stop);
        let worker_hint = Arc::clone(&permission_hint);
        let thread = thread::Builder::new()
            .name("macos-source-audio".into())
            .spawn(move || run_worker_thread(target, worker_stop, worker_hint, frame_tx, ready_tx))
            .map_err(|err| {
                ScreenAudioError::Native(format!(
                    "failed spawning macOS screen-audio thread: {err}"
                ))
            })?;

        let session = ScreenAudioCaptureSession {
            stop,
            permission_hint,
            receiver,
            thread: Some(thread),
        };

        match ready_rx.await {
            Ok(Ok(())) => Ok(session),
            Ok(Err(err)) => {
                let _ = session.stop().await;
                Err(err)
            }
            Err(_) => {
                let _ = session.stop().await;
                Err(ScreenAudioError::Timeout)
            }
        }
    }

    struct CaptureWorker {
        target: ScreenAudioCaptureTarget,
        self_identity: ProcessIdentity,
        excluded_bundle_ids: Vec<String>,
        stop: Arc<AtomicBool>,
        permission_hint: Arc<AtomicBool>,
        permission_hint_logged: bool,
        frame_tx: mpsc::Sender<ScreenAudioPcmFrame>,
        hal_queue: DispatchRetained<DispatchQueue>,
        event_sink: HalEventSink,
        system_listeners: Vec<PropertyListenerGuard>,
        pipeline: Option<ActiveTapPipeline>,
        processor: CaptureStreamProcessor,
        silent_zero_detector: SilentZeroDetector,
        cached_target_is_running_output: bool,
        next_rebuild_attempt_us: u64,
        last_liveness_poll_us: u64,
        converted_pcm: Vec<i16>,
    }

    fn run_worker_thread(
        target: ScreenAudioCaptureTarget,
        stop: Arc<AtomicBool>,
        permission_hint: Arc<AtomicBool>,
        frame_tx: mpsc::Sender<ScreenAudioPcmFrame>,
        ready_tx: oneshot::Sender<Result<(), ScreenAudioError>>,
    ) -> Result<(), ScreenAudioError> {
        let mut worker = match CaptureWorker::initialize(target, stop, permission_hint, frame_tx) {
            Ok(worker) => {
                if ready_tx.send(Ok(())).is_err() {
                    // Caller cancelled `start()` before receiving readiness; tear down cleanly.
                    worker.teardown();
                    return Ok(());
                }
                worker
            }
            Err(err) => {
                let _ = ready_tx.send(Err(err.clone()));
                return Err(err);
            }
        };

        let result = worker.run_loop();
        worker.teardown();
        result
    }

    impl CaptureWorker {
        fn initialize(
            target: ScreenAudioCaptureTarget,
            stop: Arc<AtomicBool>,
            permission_hint: Arc<AtomicBool>,
            frame_tx: mpsc::Sender<ScreenAudioPcmFrame>,
        ) -> Result<Self, ScreenAudioError> {
            ffi::ensure_process_tap_api()?;

            let mut lookup = LiveProcessLookup::new();
            let self_pid = ffi::current_pid();
            let self_identity = lookup
                .lookup(self_pid)
                .map(|record| record.identity())
                .filter(|id| id.is_valid())
                .ok_or(ScreenAudioError::SourceExpired)?;

            let owner = target.identity().owner();
            if !is_process_alive(owner, &mut lookup) {
                return Err(ScreenAudioError::SourceExpired);
            }

            let audio_objects = query_core_audio_process_objects()?;
            let running_apps = query_running_applications(&mut lookup);

            let excluded_bundle_ids = match target.identity() {
                TargetIdentity::App {
                    target: app_root,
                    bundle_id,
                    ..
                } => {
                    if !is_process_alive(*app_root, &mut lookup) {
                        return Err(ScreenAudioError::SourceExpired);
                    }
                    if let Ok(tree) =
                        query_current_tungstn_tree(&running_apps, &audio_objects, &mut lookup)
                        && is_in_tungstn_tree(
                            app_root.pid,
                            bundle_id.as_deref(),
                            &tree,
                            &mut lookup,
                        )
                    {
                        return Err(ScreenAudioError::OwnProcess);
                    }
                    // Also directly reject capturing our own process or room owner even if parent
                    // lookup differed in a synthetic test harness.
                    if *app_root == self_identity || *app_root == owner {
                        return Err(ScreenAudioError::OwnProcess);
                    }
                    Vec::new()
                }
                TargetIdentity::System { root, packaged, .. } => resolve_safe_excluded_bundle_ids(
                    *packaged,
                    *root,
                    &running_apps,
                    &audio_objects,
                    &mut lookup,
                ),
            };

            let hal_queue = ffi::create_hal_event_queue();
            let event_sink = HalEventSink::new(thread::current());
            // Register system-level listeners BEFORE creating/starting the tap and IOProc so we
            // never miss process spawns or output-device transitions during startup.
            let system_listeners = register_system_listeners(&hal_queue, &event_sink)?;

            let now_us = ffi::current_host_time_us();
            let (pipeline, processor) = match target.identity() {
                TargetIdentity::System { owner, root, .. } => {
                    let excluded_ids = resolve_excluded_audio_objects(
                        &audio_objects,
                        &mut lookup,
                        self_identity,
                        *owner,
                        *root,
                    );
                    let spec = TapDescriptionSpec::GlobalExclude {
                        excluded_object_ids: &excluded_ids,
                        excluded_bundle_ids: &excluded_bundle_ids,
                    };
                    let pipeline = ActiveTapPipeline::create(&spec, &hal_queue, &event_sink)?;
                    (Some(pipeline), CaptureStreamProcessor::new_active())
                }
                TargetIdentity::App {
                    target: app_root,
                    bundle_id,
                    ..
                } => {
                    let target_ids = resolve_target_app_audio_objects(
                        &audio_objects,
                        &mut lookup,
                        *app_root,
                        bundle_id.as_deref(),
                    );
                    if target_ids.is_empty() {
                        tracing::debug!(
                            pid = app_root.pid,
                            label = target.label(),
                            "selected app has no active Core Audio process objects; entering PendingApp standby"
                        );
                        (None, CaptureStreamProcessor::new_pending_app(now_us))
                    } else {
                        let spec = TapDescriptionSpec::ProcessInclude {
                            included_object_ids: &target_ids,
                        };
                        let pipeline = ActiveTapPipeline::create(&spec, &hal_queue, &event_sink)?;
                        (Some(pipeline), CaptureStreamProcessor::new_active())
                    }
                }
            };

            let cached_target_is_running_output = compute_target_running_output(
                target.identity(),
                pipeline
                    .as_ref()
                    .map_or(&[][..], |p| p.current_object_ids.as_slice()),
                Some(&audio_objects),
            );

            Ok(Self {
                target,
                self_identity,
                excluded_bundle_ids,
                stop,
                permission_hint,
                permission_hint_logged: false,
                frame_tx,
                hal_queue,
                event_sink,
                system_listeners,
                pipeline,
                processor,
                silent_zero_detector: SilentZeroDetector::new(),
                cached_target_is_running_output,
                next_rebuild_attempt_us: 0,
                last_liveness_poll_us: now_us,
                converted_pcm: Vec::with_capacity(4_096 * 2),
            })
        }

        fn run_loop(&mut self) -> Result<(), ScreenAudioError> {
            while !self.stop.load(Ordering::Acquire) {
                let now_us = ffi::current_host_time_us();

                if !self.process_hal_events(now_us)? {
                    return Ok(());
                }

                if !self.drain_live_audio(now_us)? {
                    return Ok(());
                }

                self.check_active_stall(now_us)?;

                if self.processor.mode() == CaptureStreamMode::Rebuilding
                    && now_us >= self.next_rebuild_attempt_us
                {
                    self.attempt_rebuild(now_us)?;
                }

                if self.processor.mode() != CaptureStreamMode::Active {
                    let silence = self.processor.poll_bridge_silence(now_us)?;
                    if !self.send_frames(silence, false)? {
                        return Ok(());
                    }
                }

                if now_us.saturating_sub(self.last_liveness_poll_us) >= LIVENESS_POLL_INTERVAL_US {
                    self.last_liveness_poll_us = now_us;
                    if !self.poll_periodic_checks(now_us)? {
                        return Ok(());
                    }
                }

                self.park_until_next_work();
            }
            Ok(())
        }

        fn teardown(mut self) {
            // 1. Drop active tap pipeline (listeners -> stop/destroy IOProc -> agg -> tap).
            drop(self.pipeline.take());
            // 2. Remove system-level listeners.
            self.system_listeners.clear();
            // 3. Synchronously drain the serial dispatch queue so zero callbacks remain in flight.
            self.hal_queue.exec_sync(|| {});
        }

        /// Returns `Ok(false)` when capture should stop cleanly (receiver closed or target exited).
        fn process_hal_events(&mut self, now_us: u64) -> Result<bool, ScreenAudioError> {
            let flags = self.event_sink.take_flags();
            if flags == 0 {
                return Ok(true);
            }

            if (flags & HAL_EVENT_SERVICE_RESTARTED) != 0 {
                tracing::warn!(
                    "Core Audio service restarted; rebuilding process tap behind silence bridge"
                );
                if !self.enter_rebuild_mode(now_us, REBUILD_DEBOUNCE_US)? {
                    return Ok(false);
                }
                return Ok(true);
            }

            if (flags & HAL_EVENT_REBUILD_MASK) != 0 {
                let needs_rebuild =
                    if (flags & (HAL_EVENT_REBUILD_MASK & !HAL_EVENT_DEVICE_DEAD)) != 0 {
                        true
                    } else {
                        self.pipeline.as_ref().is_some_and(|pipeline| {
                            !ffi::query_device_is_alive(pipeline.aggregate_device.device_id)
                        })
                    };

                if needs_rebuild {
                    match self.processor.mode() {
                        CaptureStreamMode::Active | CaptureStreamMode::AwaitingRejoin => {
                            tracing::info!(
                                flags,
                                "Core Audio route/format change detected; entering seamless rebuild"
                            );
                            if !self.enter_rebuild_mode(now_us, REBUILD_DEBOUNCE_US)? {
                                return Ok(false);
                            }
                            return Ok(true);
                        }
                        CaptureStreamMode::Rebuilding => {
                            self.next_rebuild_attempt_us =
                                now_us.saturating_add(REBUILD_DEBOUNCE_US);
                        }
                        CaptureStreamMode::PendingApp => {}
                    }
                }
            }

            if (flags & HAL_EVENT_PROCESS_LIST) != 0 {
                return self.refresh_process_object_list(now_us);
            }

            Ok(true)
        }

        /// Returns `Ok(false)` when owner/target exited or consumer closed.
        fn refresh_process_object_list(&mut self, now_us: u64) -> Result<bool, ScreenAudioError> {
            let mut lookup = LiveProcessLookup::new();
            if !self.check_target_and_owner_alive(&mut lookup) {
                return Ok(false);
            }

            let Ok(audio_objects) = query_core_audio_process_objects() else {
                return Ok(true);
            };

            let new_ids = self.resolve_object_ids(&audio_objects, &mut lookup);
            match self.processor.mode() {
                CaptureStreamMode::PendingApp => {
                    if !new_ids.is_empty() {
                        let spec = TapDescriptionSpec::ProcessInclude {
                            included_object_ids: &new_ids,
                        };
                        match ActiveTapPipeline::create(&spec, &self.hal_queue, &self.event_sink) {
                            Ok(pipeline) => {
                                tracing::info!(
                                    label = self.target.label(),
                                    "idle target app opened Core Audio output; transitioning to live capture"
                                );
                                self.pipeline = Some(pipeline);
                                self.processor.mark_pipeline_started_for_rejoin();
                                self.silent_zero_detector.reset();
                            }
                            Err(err) => {
                                tracing::debug!(
                                    error = %err,
                                    "deferring PendingApp pipeline activation until next process update"
                                );
                            }
                        }
                    }
                }
                CaptureStreamMode::Active | CaptureStreamMode::AwaitingRejoin => {
                    if matches!(self.target.identity(), TargetIdentity::App { .. })
                        && new_ids.is_empty()
                    {
                        tracing::info!(
                            label = self.target.label(),
                            "target app closed its Core Audio stream while alive; entering PendingApp standby"
                        );
                        self.pipeline = None;
                        self.silent_zero_detector.reset();
                        let transition = self.processor.enter_pending_app(now_us)?;
                        return self.send_frames(transition, false);
                    }

                    let changed = self
                        .pipeline
                        .as_ref()
                        .is_some_and(|pipeline| pipeline.current_object_ids != new_ids);
                    if changed {
                        let update_result = {
                            let spec = self.build_spec(&new_ids);
                            self.pipeline.as_ref().map(|pipeline| {
                                (
                                    pipeline.process_tap.tap_id,
                                    pipeline.current_object_ids.len(),
                                    ffi::update_process_tap_description(
                                        pipeline.process_tap.tap_id,
                                        &pipeline.process_tap.tap_uuid,
                                        &spec,
                                    ),
                                )
                            })
                        };
                        if let Some((tap_id, old_count, result)) = update_result {
                            match result {
                                Ok(()) => {
                                    tracing::debug!(
                                        tap_id,
                                        old_count,
                                        new_count = new_ids.len(),
                                        "updated CATapDescription in-place"
                                    );
                                    if let Some(pipeline) = self.pipeline.as_mut() {
                                        pipeline.current_object_ids = new_ids;
                                    }
                                }
                                Err(status) => {
                                    tracing::warn!(
                                        tap_id,
                                        status = %ffi::format_os_status(status),
                                        "in-place kAudioTapPropertyDescription update rejected; rebuilding behind silence bridge"
                                    );
                                    return self.enter_rebuild_mode(now_us, 0);
                                }
                            }
                        }
                    }
                }
                CaptureStreamMode::Rebuilding => {}
            }

            Ok(true)
        }

        /// Drain all available SPSC audio slots and push converted frames downstream.
        ///
        /// Returns `Ok(false)` if the receiver closed.
        fn drain_live_audio(&mut self, now_us: u64) -> Result<bool, ScreenAudioError> {
            let mut need_rebuild = false;
            let mut had_overrun = false;

            if let Some(pipeline) = self.pipeline.as_mut() {
                let overruns = pipeline.consumer.overrun_count();
                if overruns > pipeline.last_overruns {
                    tracing::warn!(
                        dropped_buffers = overruns - pipeline.last_overruns,
                        "Core Audio SPSC ring overrun; resynchronizing via silence bridge"
                    );
                    pipeline.last_overruns = overruns;
                    had_overrun = true;
                }
                let oversized = pipeline.consumer.oversized_count();
                if oversized > pipeline.last_oversized {
                    tracing::warn!(
                        oversized_buffers = oversized - pipeline.last_oversized,
                        "Core Audio HAL buffer exceeded SPSC slot capacity; triggering rebuild"
                    );
                    pipeline.last_oversized = oversized;
                    need_rebuild = true;
                }
                let mismatches = pipeline.consumer.format_mismatch_count();
                if mismatches > pipeline.last_format_mismatch {
                    tracing::warn!(
                        format_mismatches = mismatches - pipeline.last_format_mismatch,
                        "Core Audio HAL buffer layout changed; triggering rebuild"
                    );
                    pipeline.last_format_mismatch = mismatches;
                    need_rebuild = true;
                }
            }

            if need_rebuild {
                return self.enter_rebuild_mode(now_us, 0);
            }

            if had_overrun {
                if let Some(pipeline) = self.pipeline.as_mut() {
                    let _ = pipeline.converter.reset();
                }
                if self.processor.mode() == CaptureStreamMode::Active {
                    let transition = self.processor.enter_rebuilding(now_us)?;
                    self.processor.mark_pipeline_started_for_rejoin();
                    self.silent_zero_detector.reset();
                    if !self.send_frames(transition, false)? {
                        return Ok(false);
                    }
                }
            }

            loop {
                let maybe_timestamp_us = {
                    let Some(pipeline) = self.pipeline.as_mut() else {
                        break;
                    };
                    let converted_pcm = &mut self.converted_pcm;
                    let input_rate = pipeline.input_asbd.mSampleRate;
                    let dev_latency = pipeline.device_input_latency_frames;
                    let stream_latency = pipeline.stream_input_latency_frames;
                    let conv_latency = pipeline.converter.latency_us();
                    let converter = &mut pipeline.converter;

                    pipeline.consumer.try_pop_with(|slot| {
                        converted_pcm.clear();
                        let convert_res = convert_ring_slot(converter, slot, converted_pcm);
                        let buffer_ns = frames_to_ns(slot.frame_count as u64, input_rate);
                        let buffer_ticks = ffi::nanos_to_host_time(buffer_ns);
                        let fallback_ticks = ffi::current_host_time();
                        let raw_host_ticks = select_acquisition_host_time(
                            slot.input_host_time_valid.then_some(slot.input_host_time),
                            slot.now_host_time_valid.then_some(slot.now_host_time),
                            fallback_ticks,
                            buffer_ticks,
                        );
                        let acquisition_us = ffi::host_time_to_us(raw_host_ticks);
                        let capture_ts_us = compute_capture_timestamp_us(
                            acquisition_us,
                            input_rate,
                            dev_latency,
                            stream_latency,
                            conv_latency,
                        );
                        convert_res.map(|()| capture_ts_us)
                    })
                };

                let Some(popped) = maybe_timestamp_us else {
                    break;
                };

                if let Some(pipeline) = self.pipeline.as_mut() {
                    pipeline.last_audio_host_us = ffi::current_host_time_us();
                }

                match popped {
                    Ok(capture_ts_us) => {
                        let frames = self
                            .processor
                            .push_live_pcm(&mut self.converted_pcm, capture_ts_us)?;
                        let is_live = self.processor.mode() == CaptureStreamMode::Active;
                        if !self.send_frames(frames, is_live)? {
                            return Ok(false);
                        }
                    }
                    Err(err) => {
                        tracing::warn!(
                            error = %err,
                            "AudioFormatConverter failed on captured buffer; rebuilding pipeline"
                        );
                        return self.enter_rebuild_mode(ffi::current_host_time_us(), 0);
                    }
                }
            }

            Ok(true)
        }

        fn check_active_stall(&mut self, now_us: u64) -> Result<(), ScreenAudioError> {
            let Some(pipeline) = self.pipeline.as_ref() else {
                return Ok(());
            };
            if !matches!(
                self.processor.mode(),
                CaptureStreamMode::Active | CaptureStreamMode::AwaitingRejoin
            ) {
                return Ok(());
            }

            let stall_limit_us = if pipeline.consumer.callback_count() == 0 {
                INITIAL_CALLBACK_GRACE_US
            } else {
                STALL_THRESHOLD_US.max(pipeline.buffer_duration_us.saturating_mul(3))
            };

            if now_us.saturating_sub(pipeline.last_audio_host_us) > stall_limit_us {
                tracing::warn!(
                    stalled_us = now_us.saturating_sub(pipeline.last_audio_host_us),
                    stall_limit_us,
                    "Core Audio IOProc stalled; entering seamless rebuild"
                );
                let _ = self.enter_rebuild_mode(now_us, 0)?;
            }
            Ok(())
        }

        fn attempt_rebuild(&mut self, now_us: u64) -> Result<(), ScreenAudioError> {
            let mut lookup = LiveProcessLookup::new();
            if !self.check_target_and_owner_alive(&mut lookup) {
                return Err(ScreenAudioError::SourceExpired);
            }

            let audio_objects = match query_core_audio_process_objects() {
                Ok(objs) => objs,
                Err(err) => {
                    tracing::debug!(
                        error = %err,
                        "process list unavailable during Core Audio rebuild; retrying"
                    );
                    self.next_rebuild_attempt_us = now_us.saturating_add(REBUILD_RETRY_INTERVAL_US);
                    return Ok(());
                }
            };

            let object_ids = self.resolve_object_ids(&audio_objects, &mut lookup);
            if matches!(self.target.identity(), TargetIdentity::App { .. }) && object_ids.is_empty()
            {
                tracing::info!(
                    label = self.target.label(),
                    "target app has no active audio stream during rebuild; entering PendingApp standby"
                );
                self.pipeline = None;
                self.silent_zero_detector.reset();
                let _ = self.processor.enter_pending_app(now_us)?;
                return Ok(());
            }

            let spec = self.build_spec(&object_ids);
            match ActiveTapPipeline::create(&spec, &self.hal_queue, &self.event_sink) {
                Ok(pipeline) => {
                    tracing::info!(
                        tap_id = pipeline.process_tap.tap_id,
                        agg_id = pipeline.aggregate_device.device_id,
                        sample_rate = pipeline.input_asbd.mSampleRate,
                        "rebuilt Core Audio process tap pipeline; awaiting phase-aligned rejoin"
                    );
                    self.pipeline = Some(pipeline);
                    self.processor.mark_pipeline_started_for_rejoin();
                    self.silent_zero_detector.reset();
                }
                Err(err) => {
                    tracing::debug!(
                        error = %err,
                        "Core Audio rebuild attempt failed; will retry within budget"
                    );
                    self.next_rebuild_attempt_us = now_us.saturating_add(REBUILD_RETRY_INTERVAL_US);
                }
            }
            Ok(())
        }

        fn enter_rebuild_mode(
            &mut self,
            now_us: u64,
            debounce_us: u64,
        ) -> Result<bool, ScreenAudioError> {
            self.pipeline = None;
            // Drain any queued callbacks emitted by the just-removed aggregate/tap listeners
            // before starting the rebuild debounce window.
            self.hal_queue.exec_sync(|| {});
            self.silent_zero_detector.reset();
            self.next_rebuild_attempt_us = now_us.saturating_add(debounce_us);
            let transition = self.processor.enter_rebuilding(now_us)?;
            self.send_frames(transition, false)
        }

        /// Returns `Ok(false)` when target/owner exited or receiver closed.
        fn poll_periodic_checks(&mut self, now_us: u64) -> Result<bool, ScreenAudioError> {
            let mut lookup = LiveProcessLookup::new();
            if !self.check_target_and_owner_alive(&mut lookup) {
                return Ok(false);
            }

            match self.processor.mode() {
                CaptureStreamMode::Active => {
                    let current_ids = self
                        .pipeline
                        .as_ref()
                        .map_or(&[][..], |p| p.current_object_ids.as_slice());
                    self.cached_target_is_running_output =
                        compute_target_running_output(self.target.identity(), current_ids, None);
                }
                CaptureStreamMode::PendingApp => {
                    // Defensive poll in case a process-object notification raced startup.
                    return self.refresh_process_object_list(now_us);
                }
                CaptureStreamMode::Rebuilding | CaptureStreamMode::AwaitingRejoin => {}
            }

            Ok(true)
        }

        fn check_target_and_owner_alive(&self, lookup: &mut LiveProcessLookup) -> bool {
            let owner = self.target.identity().owner();
            if !is_process_alive(owner, lookup) {
                tracing::info!(owner_pid = owner.pid, "room owner exited; stopping capture");
                return false;
            }
            if let TargetIdentity::App { target, .. } = self.target.identity()
                && !is_process_alive(*target, lookup)
            {
                tracing::info!(
                    target_pid = target.pid,
                    "target app exited; stopping capture"
                );
                return false;
            }
            true
        }

        fn resolve_object_ids(
            &self,
            audio_objects: &[AudioProcessObject],
            lookup: &mut LiveProcessLookup,
        ) -> Vec<AudioObjectID> {
            match self.target.identity() {
                TargetIdentity::System { owner, root, .. } => resolve_excluded_audio_objects(
                    audio_objects,
                    lookup,
                    self.self_identity,
                    *owner,
                    *root,
                ),
                TargetIdentity::App {
                    target, bundle_id, ..
                } => resolve_target_app_audio_objects(
                    audio_objects,
                    lookup,
                    *target,
                    bundle_id.as_deref(),
                ),
            }
        }

        fn build_spec<'a>(&'a self, object_ids: &'a [AudioObjectID]) -> TapDescriptionSpec<'a> {
            match self.target.identity() {
                TargetIdentity::System { .. } => TapDescriptionSpec::GlobalExclude {
                    excluded_object_ids: object_ids,
                    excluded_bundle_ids: &self.excluded_bundle_ids,
                },
                TargetIdentity::App { .. } => TapDescriptionSpec::ProcessInclude {
                    included_object_ids: object_ids,
                },
            }
        }

        /// Send framed packets into the bounded `mpsc` channel and run silent-zero TCC heuristics
        /// on live frames. Returns `Ok(false)` if the receiver closed or stop was requested.
        fn send_frames(
            &mut self,
            frames: Vec<ScreenAudioPcmFrame>,
            observe_silent_zero: bool,
        ) -> Result<bool, ScreenAudioError> {
            for frame in frames {
                if observe_silent_zero
                    && self
                        .silent_zero_detector
                        .observe_frame(frame.samples(), self.cached_target_is_running_output)
                {
                    self.permission_hint.store(true, Ordering::Release);
                    if !self.permission_hint_logged {
                        self.permission_hint_logged = true;
                        tracing::warn!(
                            target_label = self.target.label(),
                            "macOS screen-audio tap produced >2s of exact digital silence while target audio output is active; grant audio capture access in System Settings -> Privacy & Security -> Screen & System Audio Recording -> System Audio Recording Only"
                        );
                    }
                }

                if !self.send_one_frame(frame)? {
                    return Ok(false);
                }
            }
            Ok(true)
        }

        fn send_one_frame(&self, mut frame: ScreenAudioPcmFrame) -> Result<bool, ScreenAudioError> {
            let mut backpressure_since: Option<Instant> = None;
            loop {
                match self.frame_tx.try_send(frame) {
                    Ok(()) => return Ok(true),
                    Err(mpsc::error::TrySendError::Closed(_)) => return Ok(false),
                    Err(mpsc::error::TrySendError::Full(returned)) => {
                        if self.stop.load(Ordering::Acquire) {
                            return Ok(false);
                        }
                        let started = *backpressure_since.get_or_insert_with(Instant::now);
                        if started.elapsed() >= CHANNEL_BACKPRESSURE_MAX_WAIT {
                            return Err(ScreenAudioError::Discontinuity);
                        }
                        frame = returned;
                        thread::park_timeout(WORKER_IDLE_PARK_DURATION);
                    }
                }
            }
        }

        fn park_until_next_work(&self) {
            if self
                .pipeline
                .as_ref()
                .is_some_and(|p| p.consumer.has_pending())
            {
                return;
            }
            if self.stop.load(Ordering::Acquire) {
                return;
            }

            let mut wait = WORKER_IDLE_PARK_DURATION;
            if let Some(deadline_us) = self.processor.next_silence_deadline_us() {
                let now_us = ffi::current_host_time_us();
                let remaining_us = deadline_us.saturating_sub(now_us);
                wait = wait.min(Duration::from_micros(remaining_us.max(250)));
            }
            thread::park_timeout(wait);
        }
    }

    fn convert_ring_slot(
        converter: &mut AudioFormatConverter,
        slot: &super::AudioRingSlot,
        out: &mut Vec<i16>,
    ) -> Result<(), ScreenAudioError> {
        let total_samples = slot.frame_count.saturating_mul(slot.channels);
        let sample_slice = slot.samples.get(..total_samples).ok_or_else(|| {
            ScreenAudioError::Converter("ring slot sample bounds mismatch".into())
        })?;

        if slot.non_interleaved {
            let mut planes: [&[f32]; MAX_CAPTURE_CHANNELS] = [&[]; MAX_CAPTURE_CHANNELS];
            if slot.channels == 0 || slot.channels > MAX_CAPTURE_CHANNELS {
                return Err(ScreenAudioError::Converter(format!(
                    "unsupported planar channel count {}",
                    slot.channels
                )));
            }
            for (ch, plane_slot) in planes.iter_mut().enumerate().take(slot.channels) {
                let start = ch.saturating_mul(slot.frame_count);
                let end = start.saturating_add(slot.frame_count);
                *plane_slot = sample_slice.get(start..end).ok_or_else(|| {
                    ScreenAudioError::Converter("planar ring slot slice out of bounds".into())
                })?;
            }
            converter.convert_non_interleaved_f32(&planes[..slot.channels], out)
        } else {
            converter.convert_interleaved_f32(sample_slice, out)
        }
    }

    fn resolve_safe_excluded_bundle_ids(
        packaged: bool,
        root: Option<ProcessIdentity>,
        running_apps: &[crate::process_tree::RunningAppInfo],
        audio_objects: &[AudioProcessObject],
        lookup: &mut LiveProcessLookup,
    ) -> Vec<String> {
        if !crate::is_macos_26_or_later() || !packaged {
            return Vec::new();
        }
        let Some(root_id) = root else {
            return Vec::new();
        };
        let root_bundle_id = running_apps
            .iter()
            .find(|app| app.identity() == root_id)
            .and_then(|app| app.bundle_id.as_deref())
            .or_else(|| {
                if !is_process_alive(root_id, lookup) {
                    return None;
                }
                audio_objects
                    .iter()
                    .find(|obj| obj.pid == root_id.pid)
                    .and_then(|obj| obj.bundle_id.as_deref())
            });

        if !can_use_bundle_id_exclusion(packaged, root_bundle_id) {
            return Vec::new();
        }

        let mut bundle_ids = Vec::new();
        if let Some(root_bid) = root_bundle_id
            && root_bid.starts_with(TUNGSTN_BUNDLE_ID_PREFIX)
        {
            bundle_ids.push(root_bid.to_owned());
        }
        bundle_ids
    }

    fn compute_target_running_output(
        identity: &TargetIdentity,
        current_object_ids: &[AudioObjectID],
        cached_objects: Option<&[AudioProcessObject]>,
    ) -> bool {
        match identity {
            TargetIdentity::App { .. } => current_object_ids
                .iter()
                .any(|&object_id| ffi::query_process_object_is_running_output(object_id)),
            TargetIdentity::System { .. } => {
                if let Some(objects) = cached_objects {
                    return objects.iter().any(|obj| {
                        obj.is_running_output && !current_object_ids.contains(&obj.object_id)
                    });
                }
                query_core_audio_process_objects().is_ok_and(|objects| {
                    objects.iter().any(|obj| {
                        obj.is_running_output && !current_object_ids.contains(&obj.object_id)
                    })
                })
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Unit & Hardware Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::thread;
    #[cfg(target_os = "macos")]
    use std::time::Duration;

    use super::*;

    #[test]
    fn spsc_ring_wraparound_overrun_and_concurrent_integrity() {
        // 1. Deterministic wrap-around, slot metadata handoff, & diagnostic accounting.
        let (producer, mut consumer) = spsc_audio_ring(4, 16);
        producer.record_callback(1_000);
        producer.record_callback(0);
        producer.record_oversized();
        producer.record_format_mismatch();
        assert_eq!(consumer.callback_count(), 2);
        assert_eq!(consumer.oversized_count(), 1);
        assert_eq!(consumer.format_mismatch_count(), 1);
        assert_eq!(producer.try_push_with(|_| false), RingPushOutcome::Rejected);
        assert!(!consumer.has_pending());

        for i in 0..4u64 {
            let res = producer.try_push_with(|slot| {
                slot.frame_count = 4;
                slot.channels = 2;
                slot.input_host_time = i + 1;
                slot.input_host_time_valid = i % 2 == 0;
                slot.now_host_time = i + 100;
                slot.now_host_time_valid = true;
                slot.non_interleaved = i % 2 == 1;
                slot.samples[0] = i as f32;
                true
            });
            assert_eq!(res, RingPushOutcome::Pushed);
        }
        // 5th push overflows full 4-slot ring.
        assert_eq!(producer.try_push_with(|_| true), RingPushOutcome::Full);
        assert_eq!(consumer.overrun_count(), 1);

        // Drain 2 slots, then wrap around with 2 more pushes.
        for expected in 0..2u64 {
            let val = consumer
                .try_pop_with(|slot| {
                    (
                        slot.input_host_time,
                        slot.input_host_time_valid,
                        slot.now_host_time,
                        slot.now_host_time_valid,
                        slot.frame_count,
                        slot.channels,
                        slot.non_interleaved,
                        slot.samples[0],
                    )
                })
                .expect("expected slot");
            assert_eq!(
                val,
                (
                    expected + 1,
                    expected % 2 == 0,
                    expected + 100,
                    true,
                    4,
                    2,
                    expected % 2 == 1,
                    expected as f32,
                )
            );
        }
        for i in 4..6u64 {
            let res = producer.try_push_with(|slot| {
                slot.input_host_time = i + 1;
                slot.input_host_time_valid = i % 2 == 0;
                slot.now_host_time = i + 100;
                slot.now_host_time_valid = true;
                slot.non_interleaved = i % 2 == 1;
                slot.samples[0] = i as f32;
                true
            });
            assert_eq!(res, RingPushOutcome::Pushed);
        }
        for expected in 2..6u64 {
            let val = consumer
                .try_pop_with(|slot| {
                    (
                        slot.input_host_time,
                        slot.input_host_time_valid,
                        slot.now_host_time,
                        slot.now_host_time_valid,
                        slot.non_interleaved,
                        slot.samples[0],
                    )
                })
                .expect("expected wrapped slot");
            assert_eq!(
                val,
                (
                    expected + 1,
                    expected % 2 == 0,
                    expected + 100,
                    true,
                    expected % 2 == 1,
                    expected as f32,
                )
            );
        }
        assert!(consumer.try_pop_with(|_| ()).is_none());

        // 2. Concurrent SPSC stress test verifying exact ordering and zero data corruption.
        let (prod, mut cons) = spsc_audio_ring(16, 64);
        let total_packets: u64 = 20_000;
        let done = Arc::new(AtomicBool::new(false));
        let done_reader = Arc::clone(&done);

        let producer_handle = thread::spawn(move || {
            let mut pushed = 0u64;
            while pushed < total_packets {
                let res = prod.try_push_with(|slot| {
                    slot.input_host_time = pushed;
                    slot.frame_count = 32;
                    slot.channels = 2;
                    for (idx, s) in slot.samples[..64].iter_mut().enumerate() {
                        *s = (pushed as f32) + (idx as f32 * 0.001);
                    }
                    true
                });
                match res {
                    RingPushOutcome::Pushed => pushed += 1,
                    RingPushOutcome::Full => thread::yield_now(),
                    other => panic!("unexpected ring push outcome: {other:?}"),
                }
            }
            done.store(true, Ordering::Release);
        });

        let mut received = 0u64;
        while received < total_packets {
            if let Some((ts, first, last)) =
                cons.try_pop_with(|slot| (slot.input_host_time, slot.samples[0], slot.samples[63]))
            {
                assert_eq!(ts, received);
                assert!((first - (received as f32)).abs() < 1e-6);
                assert!((last - ((received as f32) + 0.063)).abs() < 1e-4);
                received += 1;
            } else {
                if done_reader.load(Ordering::Acquire) && !cons.has_pending() {
                    break;
                }
                thread::yield_now();
            }
        }
        producer_handle
            .join()
            .expect("producer thread should not panic");
        assert_eq!(received, total_packets);
    }

    #[test]
    fn silent_zero_detector_triggers_once_after_200_frames_and_resets() {
        let mut detector = SilentZeroDetector::new();
        let zero_frame = vec![0i16; SCREEN_AUDIO_FRAME_INTERLEAVED_SAMPLES];
        let mut active_frame = vec![0i16; SCREEN_AUDIO_FRAME_INTERLEAVED_SAMPLES];
        active_frame[123] = 1;

        // First 200 zero frames with running output must not trigger.
        for _ in 0..SILENT_ZERO_FRAME_THRESHOLD {
            assert!(!detector.observe_frame(&zero_frame, true));
        }
        // Frame 201 (> 200 => > 2 s) triggers once.
        assert!(detector.observe_frame(&zero_frame, true));
        // Subsequent zero frames in the same episode do not re-trigger.
        for _ in 0..50 {
            assert!(!detector.observe_frame(&zero_frame, true));
        }

        // Any non-zero sample immediately resets episode state.
        assert!(!detector.observe_frame(&active_frame, true));
        for _ in 0..SILENT_ZERO_FRAME_THRESHOLD {
            assert!(!detector.observe_frame(&zero_frame, true));
        }
        assert!(detector.observe_frame(&zero_frame, true));

        // `running_output == false` immediately resets counter and never triggers.
        assert!(!detector.observe_frame(&zero_frame, false));
        for _ in 0..300 {
            assert!(!detector.observe_frame(&zero_frame, false));
        }
        for _ in 0..SILENT_ZERO_FRAME_THRESHOLD {
            assert!(!detector.observe_frame(&zero_frame, true));
        }
        assert!(detector.observe_frame(&zero_frame, true));
    }

    #[test]
    fn capture_timestamp_subtracts_hal_and_converter_latency_without_double_safety_offset() {
        // 48 kHz: 48 frames = 1,000 us device input latency + 24 frames = 500 us stream latency
        // + 180 us converter latency = 1,680 us total latency.
        let acquisition_us = 10_000_000_u64;
        let ts = compute_capture_timestamp_us(acquisition_us, 48_000.0, 48, 24, 180);
        assert_eq!(ts, acquisition_us - 1_680);

        // Selecting host time prefers valid input_host_time over inNow.
        assert_eq!(
            select_acquisition_host_time(Some(5_000), Some(6_000), 7_000, 256),
            5_000
        );
        // Falls back to inNow - buffer_duration_ticks when HostTimeValid is absent on inInputTime.
        assert_eq!(
            select_acquisition_host_time(None, Some(6_000), 7_000, 256),
            5_744
        );
        // Falls back to current host time - buffer_duration_ticks when both are invalid.
        assert_eq!(select_acquisition_host_time(None, None, 7_000, 256), 6_744);
    }

    #[test]
    fn stream_processor_pending_app_to_active_and_rebuild_preserve_continuity() {
        let origin_us = 1_000_000_u64;
        let mut proc = CaptureStreamProcessor::new_pending_app(origin_us);
        assert_eq!(proc.mode(), CaptureStreamMode::PendingApp);

        // Standby emits contiguous silence frames at 10 ms cadence.
        let standby = proc
            .poll_bridge_silence(origin_us + 25_000)
            .expect("standby silence");
        assert_eq!(standby.len(), 3);
        assert_eq!(standby[0].sequence(), 1);
        assert_eq!(standby[0].capture_timestamp_us(), origin_us);
        assert_eq!(standby[1].sequence(), 2);
        assert_eq!(standby[1].capture_timestamp_us(), origin_us + 10_000);
        assert_eq!(standby[2].sequence(), 3);
        assert_eq!(standby[2].capture_timestamp_us(), origin_us + 20_000);
        assert!(standby.iter().all(|f| f.samples().iter().all(|&s| s == 0)));

        // App starts producing audio -> pipeline starts -> live audio arrives with a 2 ms gap
        // after target_us (origin + 30_000).
        proc.mark_pipeline_started_for_rejoin();
        assert_eq!(proc.mode(), CaptureStreamMode::AwaitingRejoin);

        let mut live_chunk = vec![12_000_i16; SCREEN_AUDIO_FRAME_INTERLEAVED_SAMPLES * 2];
        let rejoined = proc
            .push_live_pcm(&mut live_chunk, origin_us + 32_000)
            .expect("rejoin live audio");
        assert_eq!(proc.mode(), CaptureStreamMode::Active);
        assert_eq!(rejoined.len(), 2);
        assert_eq!(rejoined[0].sequence(), 4);
        assert_eq!(rejoined[0].capture_timestamp_us(), origin_us + 30_000);
        assert_eq!(rejoined[1].sequence(), 5);
        assert_eq!(rejoined[1].capture_timestamp_us(), origin_us + 40_000);
        // First 2 ms (96 stereo frames = 192 samples) are zero-padded; fade-in ramps cleanly up
        // to unity (12_000) by the end of the 5 ms ramp.
        assert!(rejoined[0].samples()[..192].iter().all(|&s| s == 0));
        assert_eq!(rejoined[0].samples()[192], 0);
        assert_eq!(
            rejoined[0].samples()[SCREEN_AUDIO_FRAME_INTERLEAVED_SAMPLES - 1],
            12_000
        );

        // Mid-stream device switch -> fade-out + bounded rebuild bridge -> rejoin fade-in.
        let switch_us = origin_us + 50_000;
        let fade_out_frames = proc
            .enter_rebuilding(switch_us)
            .expect("enter rebuilding with fade-out");
        assert_eq!(proc.mode(), CaptureStreamMode::Rebuilding);
        assert!(!fade_out_frames.is_empty());
        // Last emitted fade-out packet ends at exact zero.
        let last_fade = fade_out_frames.last().expect("fade-out frame");
        assert_eq!(
            last_fade.samples()[SCREEN_AUDIO_FRAME_INTERLEAVED_SAMPLES - 1],
            0
        );

        let mut expected_seq = last_fade.sequence() + 1;
        let mut last_ts = last_fade.capture_timestamp_us();

        // Emit bridge silence during rebuild.
        let bridge_frames = proc
            .poll_bridge_silence(switch_us + 45_000)
            .expect("rebuild silence");
        assert!(!bridge_frames.is_empty());
        for frame in &bridge_frames {
            assert_eq!(frame.sequence(), expected_seq);
            assert!(frame.capture_timestamp_us() > last_ts);
            expected_seq += 1;
            last_ts = frame.capture_timestamp_us();
        }

        // Rejoin with slight overlap (earlier than next target_us -> discards overlap cleanly).
        proc.mark_pipeline_started_for_rejoin();
        let next_target = proc
            .next_silence_deadline_us()
            .expect("bridge target cursor");
        let mut resumed_chunk = vec![8_000_i16; SCREEN_AUDIO_FRAME_INTERLEAVED_SAMPLES * 2];
        let resumed = proc
            .push_live_pcm(&mut resumed_chunk, next_target - 3_000)
            .expect("resumed after overlap");
        assert_eq!(proc.mode(), CaptureStreamMode::Active);
        assert!(!resumed.is_empty());
        assert_eq!(resumed[0].sequence(), expected_seq);
        assert_eq!(resumed[0].capture_timestamp_us(), next_target);
        // Starts with 5 ms fade-in from 0.
        assert_eq!(resumed[0].samples()[0], 0);
    }

    #[test]
    fn active_app_entering_pending_app_fades_out_bridges_unbounded_and_rejoins() {
        let origin_us = 2_000_000_u64;
        let mut proc = CaptureStreamProcessor::new_active();
        assert_eq!(proc.mode(), CaptureStreamMode::Active);
        assert_eq!(proc.next_silence_deadline_us(), None);

        let mut active_chunk = vec![10_000_i16; SCREEN_AUDIO_FRAME_INTERLEAVED_SAMPLES * 2];
        let live_frames = proc
            .push_live_pcm(&mut active_chunk, origin_us)
            .expect("initial live frames");
        assert_eq!(live_frames.len(), 2);
        assert_eq!(live_frames[0].sequence(), 1);
        assert_eq!(live_frames[1].sequence(), 2);

        // App closes its Core Audio output while remaining alive: fade-out cleanly to zero and
        // enter unbounded `PendingApp` standby.
        let standby_enter_us = origin_us + 20_000;
        let fade_out = proc
            .enter_pending_app(standby_enter_us)
            .expect("enter PendingApp standby");
        assert_eq!(proc.mode(), CaptureStreamMode::PendingApp);
        assert!(!fade_out.is_empty());
        let last_fade = fade_out.last().expect("fade-out tail frame");
        assert_eq!(last_fade.sequence(), 3);
        assert_eq!(
            last_fade.samples()[SCREEN_AUDIO_FRAME_INTERLEAVED_SAMPLES - 1],
            0
        );

        // Standby silence bridge stays alive past the 2,000 ms bounded rebuild budget.
        let mut expected_seq = last_fade.sequence() + 1;
        let mut last_ts = last_fade.capture_timestamp_us();
        for step in 1..=3_u64 {
            let poll_us = standby_enter_us + step * 1_000_000;
            let silence = proc
                .poll_bridge_silence(poll_us)
                .expect("unbounded PendingApp silence bridge");
            assert!(!silence.is_empty());
            for frame in &silence {
                assert_eq!(frame.sequence(), expected_seq);
                assert!(frame.capture_timestamp_us() > last_ts);
                assert!(frame.samples().iter().all(|&s| s == 0));
                expected_seq += 1;
                last_ts = frame.capture_timestamp_us();
            }
        }

        // App resumes audio -> pipeline restarts -> phase-aligned fade-in back to `Active`.
        proc.mark_pipeline_started_for_rejoin();
        assert_eq!(proc.mode(), CaptureStreamMode::AwaitingRejoin);
        let rejoin_target_us = proc
            .next_silence_deadline_us()
            .expect("standby target cursor");
        let mut resumed_chunk = vec![9_000_i16; SCREEN_AUDIO_FRAME_INTERLEAVED_SAMPLES * 2];
        let rejoined = proc
            .push_live_pcm(&mut resumed_chunk, rejoin_target_us)
            .expect("rejoin from PendingApp");
        assert_eq!(proc.mode(), CaptureStreamMode::Active);
        assert_eq!(rejoined.len(), 2);
        assert_eq!(rejoined[0].sequence(), expected_seq);
        assert_eq!(rejoined[0].capture_timestamp_us(), rejoin_target_us);
        assert_eq!(rejoined[0].samples()[0], 0);
        assert_eq!(
            rejoined[0].samples()[SCREEN_AUDIO_FRAME_INTERLEAVED_SAMPLES - 1],
            9_000
        );
    }

    #[test]
    fn rebuild_budget_exceeded_returns_discontinuity() {
        let origin_us = 5_000_000_u64;
        let mut proc = CaptureStreamProcessor::new_active();
        let _ = proc.enter_rebuilding(origin_us).expect("enter rebuilding");
        assert!(
            proc.poll_bridge_silence(origin_us + SCREEN_AUDIO_DEFAULT_REBUILD_BUDGET_US)
                .is_ok()
        );
        let err = proc
            .poll_bridge_silence(origin_us + SCREEN_AUDIO_DEFAULT_REBUILD_BUDGET_US + 1)
            .expect_err("exceeding 2,000 ms rebuild budget must fault cleanly");
        assert_eq!(err, ScreenAudioError::Discontinuity);
    }

    #[cfg(target_os = "macos")]
    #[test]
    #[ignore = "requires macOS 14.2+ live Core Audio Process Tap hardware"]
    fn live_macos_system_output_capture_streams_contiguous_frames_with_zero_leaked_taps() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("build tokio runtime");

        rt.block_on(async {
            assert!(crate::is_macos_14_2_or_later());

            let taps_before = crate::ffi::query_tap_list().expect("query tap list before");
            let inventory =
                crate::MacosScreenAudioInventory::discover(1).expect("live macOS discovery");
            let system_id =
                tungstn_media::ScreenAudioSourceId::new(crate::inventory::SYSTEM_AUDIO_SOURCE_ID)
                    .expect("system source id");
            let target = inventory
                .resolve(&system_id)
                .expect("system capture target");

            let mut session = ScreenAudioCaptureSession::start(target)
                .await
                .expect("start live SystemOutput capture");

            let mut frames = Vec::with_capacity(20);
            let deadline = std::time::Instant::now() + Duration::from_secs(5);
            while frames.len() < 20 {
                assert!(
                    std::time::Instant::now() < deadline,
                    "timed out waiting for 20 contiguous frames (got {})",
                    frames.len()
                );
                let frame = session
                    .recv()
                    .await
                    .expect("session ended before emitting 20 frames");
                frames.push(frame);
            }

            let mut prev_ts = 0_u64;
            for (idx, frame) in frames.iter().enumerate() {
                let expected_seq = (idx as u64) + 1;
                assert_eq!(frame.sequence(), expected_seq);
                assert_eq!(
                    frame.samples().len(),
                    crate::SCREEN_AUDIO_INTERLEAVED_SAMPLES
                );
                assert!(
                    frame.capture_timestamp_us() > prev_ts,
                    "timestamp must be strictly monotonic: prev={prev_ts}, cur={}",
                    frame.capture_timestamp_us()
                );
                prev_ts = frame.capture_timestamp_us();
            }

            eprintln!(
                "live SystemOutput: received {} contiguous 10ms frames (first_ts={} us, last_ts={} us, span={} us)",
                frames.len(),
                frames[0].capture_timestamp_us(),
                prev_ts,
                prev_ts.saturating_sub(frames[0].capture_timestamp_us())
            );

            session.stop().await.expect("stop live capture cleanly");

            // Allow a brief grace window if coreaudiod finishes async tap list teardown.
            let mut taps_after = crate::ffi::query_tap_list().expect("query tap list after");
            let cleanup_deadline = std::time::Instant::now() + Duration::from_millis(500);
            while taps_after.len() > taps_before.len()
                && std::time::Instant::now() < cleanup_deadline
            {
                thread::sleep(Duration::from_millis(20));
                taps_after = crate::ffi::query_tap_list().expect("query tap list after retry");
            }
            let leaked: Vec<u32> = taps_after
                .iter()
                .copied()
                .filter(|id| !taps_before.contains(id))
                .collect();
            assert!(
                leaked.is_empty(),
                "expected zero leaked Core Audio taps, found {leaked:?} (before={taps_before:?}, after={taps_after:?})"
            );
        });
    }

    #[cfg(target_os = "macos")]
    #[test]
    #[ignore = "requires macOS 14.2+ live Core Audio Process Tap hardware"]
    fn live_macos_pending_app_standby_streams_silence_bridge_with_zero_leaked_taps() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("build tokio runtime");

        rt.block_on(async {
            assert!(crate::is_macos_14_2_or_later());

            let taps_before = crate::ffi::query_tap_list().expect("query tap list before");
            let inventory =
                crate::MacosScreenAudioInventory::discover(1).expect("live macOS discovery");

            // Find an idle GUI application (zero active Core Audio process objects) to exercise
            // `PendingApp` standby directly.
            let mut lookup = crate::process_tree::LiveProcessLookup::new();
            let audio_objects =
                crate::process_tree::query_core_audio_process_objects().expect("audio objects");
            let idle_target = inventory
                .available_targets()
                .filter_map(|(_, target)| match target.identity() {
                    crate::TargetIdentity::App {
                        target: app_root,
                        bundle_id,
                        ..
                    } => {
                        let objs = crate::process_tree::resolve_target_app_audio_objects(
                            &audio_objects,
                            &mut lookup,
                            *app_root,
                            bundle_id.as_deref(),
                        );
                        objs.is_empty().then(|| target.clone())
                    }
                    crate::TargetIdentity::System { .. } => None,
                })
                .next()
                .expect("expected at least one idle GUI app (e.g. Finder) on macOS desktop");

            eprintln!(
                "live PendingApp standby target: {} ({})",
                idle_target.label(),
                idle_target.target_object()
            );

            let mut session = ScreenAudioCaptureSession::start(idle_target)
                .await
                .expect("start PendingApp capture immediately without failing");

            let mut prev_ts = 0_u64;
            for expected_seq in 1..=10u64 {
                let frame = session
                    .recv()
                    .await
                    .expect("PendingApp must immediately emit silence-bridge frames");
                assert_eq!(frame.sequence(), expected_seq);
                assert_eq!(
                    frame.samples().len(),
                    crate::SCREEN_AUDIO_INTERLEAVED_SAMPLES
                );
                assert!(frame.samples().iter().all(|&s| s == 0));
                assert!(frame.capture_timestamp_us() > prev_ts);
                prev_ts = frame.capture_timestamp_us();
            }

            assert!(
                !session.take_silent_zero_permission_hint(),
                "PendingApp synthetic standby silence must never trigger TCC denial hint"
            );

            session
                .stop()
                .await
                .expect("stop PendingApp session cleanly");

            let taps_after = crate::ffi::query_tap_list().expect("query tap list after");
            let leaked: Vec<u32> = taps_after
                .iter()
                .copied()
                .filter(|id| !taps_before.contains(id))
                .collect();
            assert!(
                leaked.is_empty(),
                "PendingApp standby must leak zero Core Audio taps, found {leaked:?}"
            );
        });
    }
}
