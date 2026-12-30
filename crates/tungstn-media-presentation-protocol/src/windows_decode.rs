//! Windows decode worker control. Compressed access units use read-only mappings;
//! GPU output names an NT handle in the authenticated worker process.
use crate::{
    decode::{MAX_INPUT_BYTES, MAX_PENDING_BYTES, MAX_PENDING_INPUTS},
    windows::Frame,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::VecDeque,
    sync::{
        Arc, Condvar, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};
pub const VERSION: u16 = 2;
/// Maximum ASCII byte length accepted for `target_gpu_device` (for example `pci:10de:2520`).
pub const MAX_TARGET_GPU_DEVICE_LEN: usize = 128;
/// Maximum ASCII byte length accepted for human-readable `decode_device` telemetry.
pub const MAX_DECODE_DEVICE_LEN: usize = 256;
/// Maximum number of supervised worker restarts permitted before falling back permanently.
pub const MAX_RESTARTS: u8 = 1;
/// Minimum delay between supervised worker restart attempts.
pub const RESTART_BACKOFF: Duration = Duration::from_secs(1);

/// Result of evaluating an encoded access unit against the Windows decode worker state machine.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DecodeDecision {
    /// Access unit was admitted into the bounded pending queue.
    Accepted,
    /// Caller must request a keyframe before decoding can continue.
    ///
    /// `budget_exceeded` is `true` when admitting the access unit would have
    /// exceeded [`MAX_PENDING_INPUTS`] or [`MAX_PENDING_BYTES`], marking the
    /// active [`DecodeGeneration`] as failed.
    NeedKeyframe {
        /// Whether the pending queue count or byte budget overflowed.
        budget_exceeded: bool,
    },
    /// Hardware worker decoding cannot continue and the caller must fall back.
    Fallback,
}

struct PendingQueue<T> {
    inputs: VecDeque<T>,
    bytes: usize,
    releases: VecDeque<u64>,
    needs_key: bool,
}

impl<T> Default for PendingQueue<T> {
    fn default() -> Self {
        Self {
            inputs: VecDeque::new(),
            bytes: 0,
            releases: VecDeque::new(),
            needs_key: true,
        }
    }
}

/// Per-generation shared state for a Windows hardware decode worker.
///
/// Tracks worker liveness (`closed`, `failed`, `import_failed`), enforces the
/// initial keyframe requirement and bounded input/byte queues across queued and
/// in-flight inputs, and queues texture lease releases back to the worker.
pub struct DecodeGeneration<T> {
    closed: AtomicBool,
    failed: AtomicBool,
    import_failed: AtomicBool,
    queue: Mutex<PendingQueue<T>>,
    space: Condvar,
}

impl<T> Default for DecodeGeneration<T> {
    fn default() -> Self {
        Self::new()
    }
}

impl<T> DecodeGeneration<T> {
    /// Creates a fresh generation waiting for its initial keyframe.
    pub fn new() -> Self {
        Self {
            closed: AtomicBool::new(false),
            failed: AtomicBool::new(false),
            import_failed: AtomicBool::new(false),
            queue: Mutex::default(),
            space: Condvar::new(),
        }
    }

    /// Returns `true` while this generation has neither been closed nor failed.
    pub fn is_valid(&self) -> bool {
        !self.is_closed() && !self.is_failed()
    }

    /// Returns `true` once the decoder has been released or reconfigured.
    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::Acquire)
    }

    /// Returns `true` once this generation has entered a failed state.
    pub fn is_failed(&self) -> bool {
        self.failed.load(Ordering::Acquire)
    }

    /// Returns `true` when failure was triggered by a GPU texture import error.
    pub fn is_import_failed(&self) -> bool {
        self.import_failed.load(Ordering::Acquire)
    }

    /// Marks this generation as closed so worker loops and frame leases stop using it.
    pub fn close(&self) {
        self.closed.store(true, Ordering::Release);
        let _guard = self
            .queue
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        self.space.notify_all();
    }

    /// Marks this generation as failed so subsequent decode calls evaluate restart/fallback.
    pub fn fail(&self) {
        self.failed.store(true, Ordering::Release);
        let _guard = self
            .queue
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        self.space.notify_all();
    }

    /// Records a permanent GPU texture import failure, preventing worker restarts.
    pub fn mark_import_failed(&self) {
        self.import_failed.store(true, Ordering::Release);
        self.failed.store(true, Ordering::Release);
        let _guard = self
            .queue
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        self.space.notify_all();
    }

    /// Applies bounded backpressure on the SDK decode thread while `max_queued` or more inputs are
    /// already queued (or the compressed byte budget cannot yet fit `byte_len`), preventing RTX /
    /// catch-up frame bursts from overflowing [`MAX_PENDING_INPUTS`] in a single millisecond.
    ///
    /// Wakes immediately on [`Self::poll_worker_work`], [`Self::complete`], [`Self::close`], or
    /// [`Self::fail`], and never blocks longer than `timeout`.
    pub fn wait_for_capacity(&self, max_queued: usize, byte_len: usize, timeout: Duration) {
        if !self.is_valid() || byte_len == 0 || (byte_len as u64) > MAX_INPUT_BYTES {
            return;
        }
        let max_queued = max_queued.clamp(1, MAX_PENDING_INPUTS - 1);
        let deadline = Instant::now() + timeout;
        let mut queue = self
            .queue
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        while self.is_valid()
            && (queue.inputs.len() >= max_queued
                || byte_len > (MAX_PENDING_BYTES as usize).saturating_sub(queue.bytes))
        {
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                break;
            };
            if remaining.is_zero() {
                break;
            }
            let (next_queue, result) = self
                .space
                .wait_timeout(queue, remaining)
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            queue = next_queue;
            if result.timed_out() {
                break;
            }
        }
    }

    /// Admits an encoded access unit into the bounded pending queue.
    ///
    /// Rejects closed generations and out-of-range input sizes with
    /// [`DecodeDecision::Fallback`], requires a keyframe until the first frame is
    /// accepted, and fails the generation if accepting the input would exceed
    /// [`MAX_PENDING_INPUTS`] or [`MAX_PENDING_BYTES`].
    pub fn admit(&self, input: T, byte_len: usize, keyframe: bool) -> DecodeDecision {
        if self.is_closed() || byte_len == 0 || (byte_len as u64) > MAX_INPUT_BYTES {
            return DecodeDecision::Fallback;
        }
        let mut queue = self
            .queue
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if queue.needs_key && !keyframe {
            return DecodeDecision::NeedKeyframe {
                budget_exceeded: false,
            };
        }
        if queue.inputs.len() >= MAX_PENDING_INPUTS - 1
            || byte_len > (MAX_PENDING_BYTES as usize).saturating_sub(queue.bytes)
        {
            self.failed.store(true, Ordering::Release);
            return DecodeDecision::NeedKeyframe {
                budget_exceeded: true,
            };
        }
        queue.needs_key = false;
        queue.bytes += byte_len;
        queue.inputs.push_back(input);
        DecodeDecision::Accepted
    }

    /// Queues a texture lease token for asynchronous release if this generation is still valid.
    pub fn enqueue_release(&self, token: u64) {
        if self.is_valid() {
            self.queue
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .releases
                .push_back(token);
        }
    }

    /// Drains pending texture release tokens and optionally pops the next queued input.
    ///
    /// Popping an input transfers ownership to the worker loop without decrementing
    /// [`Self::pending_bytes`]; the worker must call [`Self::complete`] once the
    /// worker acknowledges completion so in-flight compressed mappings remain
    /// accounted for in the byte budget.
    pub fn poll_worker_work(&self, awaiting_input: bool) -> (VecDeque<u64>, Option<T>) {
        let mut queue = self
            .queue
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let releases = std::mem::take(&mut queue.releases);
        let input = if awaiting_input {
            None
        } else {
            queue.inputs.pop_front()
        };
        if input.is_some() {
            self.space.notify_all();
        }
        (releases, input)
    }

    /// Returns `true` when there are pending release acknowledgments or (when not
    /// currently awaiting an in-flight input acceptance) queued compressed inputs.
    pub fn has_worker_work(&self, awaiting_input: bool) -> bool {
        let queue = self
            .queue
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        !queue.releases.is_empty() || (!awaiting_input && !queue.inputs.is_empty())
    }

    /// Releases the compressed-byte budget reserved for a completed worker input.
    pub fn complete(&self, input_bytes: usize) {
        let mut queue = self
            .queue
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        queue.bytes = queue.bytes.saturating_sub(input_bytes);
        self.space.notify_all();
    }

    /// Number of admitted inputs currently waiting in the queue (excluding any in-flight input).
    pub fn pending_inputs(&self) -> usize {
        self.queue
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .inputs
            .len()
    }

    /// Total compressed bytes across queued inputs and any input currently owned by the worker.
    pub fn pending_bytes(&self) -> usize {
        self.queue
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .bytes
    }
}

/// Retry and admission controller spanning [`DecodeGeneration`] restarts.
#[derive(Debug)]
pub struct DecodeController {
    retries: u8,
    retry_at: Instant,
}

impl Default for DecodeController {
    fn default() -> Self {
        Self::new(Instant::now())
    }
}

impl DecodeController {
    /// Creates a controller with zero restart attempts and an immediately elapsed backoff.
    pub fn new(now: Instant) -> Self {
        Self {
            retries: 0,
            retry_at: now,
        }
    }

    /// Number of worker restarts already initiated by this controller.
    pub fn retries(&self) -> u8 {
        self.retries
    }

    /// Evaluates admission for an encoded access unit against `generation`.
    ///
    /// If `generation` has failed, checks GPU import failure, restart exhaustion
    /// ([`MAX_RESTARTS`]), keyframe readiness, and [`RESTART_BACKOFF`]. When a
    /// restart is permitted, consumes one retry attempt, arms the next backoff
    /// deadline, invokes `restart` to obtain a fresh active [`DecodeGeneration`],
    /// and admits `input` into that replacement generation.
    pub fn decode<T, F>(
        &mut self,
        generation: &DecodeGeneration<T>,
        input: T,
        byte_len: usize,
        keyframe: bool,
        now: Instant,
        restart: F,
    ) -> DecodeDecision
    where
        F: FnOnce() -> Option<Arc<DecodeGeneration<T>>>,
    {
        let restarted;
        let active = if generation.is_failed() {
            if self.retries >= MAX_RESTARTS || generation.is_import_failed() {
                return DecodeDecision::Fallback;
            }
            if !keyframe || now < self.retry_at {
                return DecodeDecision::NeedKeyframe {
                    budget_exceeded: false,
                };
            }
            self.retries += 1;
            self.retry_at = now + RESTART_BACKOFF;
            let Some(next) = restart() else {
                return DecodeDecision::Fallback;
            };
            restarted = next;
            restarted.as_ref()
        } else {
            generation
        };
        active.admit(input, byte_len, keyframe)
    }
}
#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    pub version: u16,
    pub nonce: [u8; 16],
    pub generation: u64,
    pub request_id: u64,
    pub operation: Operation,
}
#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case", deny_unknown_fields)]
pub enum Operation {
    Configure {
        codec: String,
        #[serde(default)]
        target_gpu_device: Option<String>,
    },
    Input {
        mapping: u64,
        size: u64,
        rtp_timestamp: u32,
        keyframe: bool,
    },
    Release {
        token: u64,
    },
    Close,
}
impl Request {
    pub fn validate(
        &self,
        nonce: &[u8; 16],
        generation: u64,
        last: u64,
    ) -> Result<(), &'static str> {
        if self.version != VERSION
            || !crate::nonce_matches(&self.nonce, nonce)
            || generation == 0
            || self.generation != generation
            || self.request_id <= last
            || self.request_id > i64::MAX as u64
        {
            return Err("invalid decoder identity");
        }
        match &self.operation {
            Operation::Configure {
                codec,
                target_gpu_device,
            } => {
                if !matches!(codec.as_str(), "av1" | "h264" | "hevc" | "vp9") {
                    return Err("unsupported decoder codec");
                }
                if let Some(device) = target_gpu_device
                    && (device.len() > MAX_TARGET_GPU_DEVICE_LEN || !device.is_ascii())
                {
                    return Err("invalid target GPU device");
                }
            }
            Operation::Input { mapping, size, .. } => {
                if *mapping == 0
                    || *mapping > isize::MAX as u64
                    || *size == 0
                    || *size > MAX_INPUT_BYTES
                {
                    return Err("invalid compressed mapping");
                }
            }
            Operation::Release { token: 0 } => {
                return Err("invalid release token");
            }
            Operation::Release { .. } | Operation::Close => {}
        }
        Ok(())
    }
}
#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Response {
    pub version: u16,
    pub nonce: [u8; 16],
    pub generation: u64,
    pub request_id: u64,
    pub event: Event,
}
#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case", deny_unknown_fields)]
pub enum Event {
    Configured {
        adapter_luid: String,
        backend: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        decode_device: Option<String>,
    },
    Accepted,
    Dropped {
        input_id: u64,
    },
    Output {
        input_id: u64,
        rtp_timestamp: u32,
        frame: Box<Frame>,
    },
    Error {
        message: String,
    },
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_stale_identity_and_unbounded_input() {
        let mut request = Request {
            version: VERSION,
            nonce: [1; 16],
            generation: 2,
            request_id: 1,
            operation: Operation::Input {
                mapping: 4,
                size: MAX_INPUT_BYTES,
                rtp_timestamp: 0,
                keyframe: true,
            },
        };
        assert!(request.validate(&[1; 16], 2, 0).is_ok());
        assert!(request.validate(&[1; 16], 2, 1).is_err());
        assert!(request.validate(&[1; 16], 3, 0).is_err());
        assert!(request.validate(&[2; 16], 2, 0).is_err());
        request.version += 1;
        assert!(request.validate(&[1; 16], 2, 0).is_err());
        request.version = VERSION;
        request.operation = Operation::Input {
            mapping: 4,
            size: MAX_INPUT_BYTES + 1,
            rtp_timestamp: 0,
            keyframe: true,
        };
        assert!(request.validate(&[1; 16], 2, 0).is_err());
        assert!(serde_json::from_str::<Operation>(r#"{"kind":"input","mapping":4,"size":1,"rtp_timestamp":0,"keyframe":true,"pointer":4}"#).is_err());
    }

    #[test]
    fn configure_validates_codec_and_target_gpu_device_bounds() {
        for codec in ["av1", "h264", "hevc", "vp9"] {
            let req = Request {
                version: VERSION,
                nonce: [3; 16],
                generation: 1,
                request_id: 1,
                operation: Operation::Configure {
                    codec: codec.into(),
                    target_gpu_device: Some("pci:10de:2520".into()),
                },
            };
            assert!(req.validate(&[3; 16], 1, 0).is_ok());
        }

        // Omitting target_gpu_device deserializes via #[serde(default)] to None.
        let decoded: Operation =
            serde_json::from_str(r#"{"kind":"configure","codec":"av1"}"#).expect("configure json");
        assert!(matches!(
            decoded,
            Operation::Configure {
                ref codec,
                target_gpu_device: None,
            } if codec == "av1"
        ));

        // Unsupported codecs must be rejected.
        for bad_codec in ["", "vp8", "AV1", "H264", "mpeg2"] {
            let req = Request {
                version: VERSION,
                nonce: [3; 16],
                generation: 1,
                request_id: 1,
                operation: Operation::Configure {
                    codec: bad_codec.into(),
                    target_gpu_device: None,
                },
            };
            assert!(req.validate(&[3; 16], 1, 0).is_err());
        }

        // Target GPU device boundary: 128 ASCII bytes allowed; 129 bytes or non-ASCII rejected.
        let max_len = Request {
            version: VERSION,
            nonce: [3; 16],
            generation: 1,
            request_id: 1,
            operation: Operation::Configure {
                codec: "av1".into(),
                target_gpu_device: Some("a".repeat(MAX_TARGET_GPU_DEVICE_LEN)),
            },
        };
        assert!(max_len.validate(&[3; 16], 1, 0).is_ok());

        let oversized = Request {
            version: VERSION,
            nonce: [3; 16],
            generation: 1,
            request_id: 1,
            operation: Operation::Configure {
                codec: "av1".into(),
                target_gpu_device: Some("a".repeat(MAX_TARGET_GPU_DEVICE_LEN + 1)),
            },
        };
        assert!(oversized.validate(&[3; 16], 1, 0).is_err());

        let non_ascii = Request {
            version: VERSION,
            nonce: [3; 16],
            generation: 1,
            request_id: 1,
            operation: Operation::Configure {
                codec: "h264".into(),
                target_gpu_device: Some("pci:10de:é".into()),
            },
        };
        assert!(non_ascii.validate(&[3; 16], 1, 0).is_err());
    }

    #[test]
    fn v2_events_round_trip_and_reject_unknown_fields() {
        let configured = Event::Configured {
            adapter_luid: "00000000000123de".into(),
            backend: "d3d11va".into(),
            decode_device: Some(
                "NVIDIA GeForce RTX 3060 Laptop GPU (000000000000de4e) -> AMD Radeon(TM) Graphics (000000000000ceaf)"
                    .into(),
            ),
        };
        let encoded = serde_json::to_string(&configured).expect("serialize configured");
        assert!(matches!(
            serde_json::from_str::<Event>(&encoded).expect("deserialize configured"),
            Event::Configured {
                adapter_luid,
                backend,
                decode_device: Some(decode_device),
            } if adapter_luid == "00000000000123de"
                && backend == "d3d11va"
                && decode_device == "NVIDIA GeForce RTX 3060 Laptop GPU (000000000000de4e) -> AMD Radeon(TM) Graphics (000000000000ceaf)"
        ));

        let configured_without_device = Event::Configured {
            adapter_luid: "000000000000ceaf".into(),
            backend: "mf-d3d11".into(),
            decode_device: None,
        };
        let encoded_without =
            serde_json::to_string(&configured_without_device).expect("serialize without device");
        assert!(!encoded_without.contains("decode_device"));
        assert!(matches!(
            serde_json::from_str::<Event>(&encoded_without).expect("deserialize without device"),
            Event::Configured {
                adapter_luid,
                backend,
                decode_device: None,
            } if adapter_luid == "000000000000ceaf" && backend == "mf-d3d11"
        ));

        // Legacy/minimal Configured payload omitting decode_device or setting null deserializes cleanly.
        assert!(matches!(
            serde_json::from_str::<Event>(
                r#"{"kind":"configured","adapter_luid":"00000000000123de","backend":"d3d11va"}"#,
            )
            .expect("deserialize legacy configured"),
            Event::Configured {
                adapter_luid,
                backend,
                decode_device: None,
            } if adapter_luid == "00000000000123de" && backend == "d3d11va"
        ));
        assert!(matches!(
            serde_json::from_str::<Event>(
                r#"{"kind":"configured","adapter_luid":"00000000000123de","backend":"d3d11va","decode_device":null}"#,
            )
            .expect("deserialize null decode_device"),
            Event::Configured {
                decode_device: None,
                ..
            }
        ));
        // Unknown fields on Configured must still fail closed.
        assert!(
            serde_json::from_str::<Event>(
                r#"{"kind":"configured","adapter_luid":"00000000000123de","backend":"d3d11va","extra":true}"#,
            )
            .is_err()
        );

        let accepted = serde_json::to_string(&Event::Accepted).expect("serialize accepted");
        assert!(matches!(
            serde_json::from_str::<Event>(&accepted).expect("deserialize accepted"),
            Event::Accepted
        ));

        let dropped = serde_json::to_string(&Event::Dropped { input_id: 42 }).expect("dropped");
        assert!(matches!(
            serde_json::from_str::<Event>(&dropped).expect("deserialize dropped"),
            Event::Dropped { input_id: 42 }
        ));

        // Legacy v1 "complete" event must fail closed.
        assert!(serde_json::from_str::<Event>(r#"{"kind":"complete"}"#).is_err());
    }

    #[test]
    fn decoder_requires_a_key_then_bounds_the_reference_chain() {
        let now = Instant::now();
        let mut controller = DecodeController::new(now);
        let generation = DecodeGeneration::<u32>::new();

        assert_eq!(
            controller.decode(&generation, 0, 1, false, now, || None),
            DecodeDecision::NeedKeyframe {
                budget_exceeded: false
            }
        );
        assert_eq!(
            controller.decode(&generation, 1, 1, true, now, || None),
            DecodeDecision::Accepted
        );
        for frame in 1..MAX_PENDING_INPUTS - 1 {
            assert_eq!(
                controller.decode(&generation, frame as u32 + 1, 1, false, now, || None),
                DecodeDecision::Accepted
            );
        }
        assert_eq!(
            controller.decode(&generation, 99, 1, false, now, || None),
            DecodeDecision::NeedKeyframe {
                budget_exceeded: true
            }
        );
        assert!(generation.is_failed());
        assert_eq!(generation.pending_inputs(), MAX_PENDING_INPUTS - 1);
    }

    #[test]
    fn byte_budget_includes_input_already_owned_by_worker() {
        let now = Instant::now();
        let mut controller = DecodeController::new(now);
        let generation = DecodeGeneration::<()>::new();
        let chunk = MAX_INPUT_BYTES as usize;

        // A sent mapping still counts until Complete; removing it from the queue must not
        // allow the callback to allocate another full compressed-input budget.
        for (index, size) in [chunk, chunk, chunk, chunk - 1].into_iter().enumerate() {
            assert_eq!(
                controller.decode(&generation, (), size, index == 0, now, || None),
                DecodeDecision::Accepted
            );
            let (_, popped) = generation.poll_worker_work(false);
            assert!(popped.is_some());
        }
        assert_eq!(generation.pending_inputs(), 0);
        assert_eq!(generation.pending_bytes(), MAX_PENDING_BYTES as usize - 1);

        assert_eq!(
            controller.decode(&generation, (), 1, false, now, || None),
            DecodeDecision::Accepted
        );
        assert_eq!(
            controller.decode(&generation, (), 1, false, now, || None),
            DecodeDecision::NeedKeyframe {
                budget_exceeded: true
            }
        );
        assert_eq!(generation.pending_bytes(), MAX_PENDING_BYTES as usize);

        generation.complete(chunk);
        assert_eq!(
            generation.pending_bytes(),
            MAX_PENDING_BYTES as usize - chunk
        );
    }

    #[test]
    fn import_failure_and_exhausted_restart_fall_back_without_retrying_gpu() {
        let now = Instant::now();
        let mut controller = DecodeController::new(now);
        let generation = DecodeGeneration::<()>::new();
        let mut restarts = 0_u32;

        generation.mark_import_failed();
        assert_eq!(
            controller.decode(&generation, (), 1, true, now, || {
                restarts += 1;
                Some(Arc::new(DecodeGeneration::new()))
            }),
            DecodeDecision::Fallback
        );
        assert_eq!(restarts, 0);

        let failed = DecodeGeneration::<()>::new();
        failed.fail();
        let mut restarted_generation = None;
        assert_eq!(
            controller.decode(&failed, (), 1, true, now, || {
                restarts += 1;
                let next = Arc::new(DecodeGeneration::new());
                restarted_generation = Some(next.clone());
                Some(next)
            }),
            DecodeDecision::Accepted
        );
        assert_eq!(restarts, 1);
        assert_eq!(controller.retries(), MAX_RESTARTS);

        let second = restarted_generation.expect("first restart must produce a fresh generation");
        second.fail();
        assert_eq!(
            controller.decode(&second, (), 1, true, now + RESTART_BACKOFF, || {
                restarts += 1;
                Some(Arc::new(DecodeGeneration::new()))
            }),
            DecodeDecision::Fallback
        );
        assert_eq!(restarts, 1);
    }

    #[test]
    fn wait_for_capacity_paces_bursts_and_wakes_immediately_on_pop_or_close() {
        let generation = Arc::new(DecodeGeneration::<u32>::new());
        for i in 0..4_u32 {
            assert_eq!(generation.admit(i, 1024, i == 0), DecodeDecision::Accepted);
        }

        // Waiter blocks when queue.inputs.len() >= 4 and wakes immediately when worker pops one.
        let waiter_gen = Arc::clone(&generation);
        let (tx, rx) = std::sync::mpsc::channel();
        let handle = std::thread::spawn(move || {
            let started = Instant::now();
            waiter_gen.wait_for_capacity(4, 1024, Duration::from_secs(2));
            let _ = tx.send(started.elapsed());
        });
        std::thread::sleep(Duration::from_millis(15));
        assert!(rx.try_recv().is_err(), "waiter should block while at cap");
        let (_, popped) = generation.poll_worker_work(false);
        assert_eq!(popped, Some(0));
        let elapsed = rx.recv_timeout(Duration::from_secs(1)).expect("woken");
        handle.join().expect("join");
        assert!(elapsed < Duration::from_millis(250));

        // Refill to 4 and verify close() wakes waiter immediately without stalling teardown.
        assert_eq!(generation.admit(9, 1024, false), DecodeDecision::Accepted);
        let waiter_gen2 = Arc::clone(&generation);
        let (tx2, rx2) = std::sync::mpsc::channel();
        let handle2 = std::thread::spawn(move || {
            let started = Instant::now();
            waiter_gen2.wait_for_capacity(4, 1024, Duration::from_secs(2));
            let _ = tx2.send(started.elapsed());
        });
        std::thread::sleep(Duration::from_millis(15));
        generation.close();
        let elapsed2 = rx2.recv_timeout(Duration::from_secs(1)).expect("woken");
        handle2.join().expect("join");
        assert!(elapsed2 < Duration::from_millis(250));
    }
}
