//! Bounded asynchronous adapter for FFmpeg's synchronous encode API. Capture
//! admission and timestamps remain owned by capture.rs; this thread has no timer.

mod ffi;

use crate::{
    MacCaptureError,
    bitstream::validate_h264_annex_b,
    encoder::{EncoderConfig, EncoderOutput},
    metrics::{MAX_IN_FLIGHT, record_timing},
};
use objc2::rc::autoreleasepool;
use objc2_core_foundation::CFRetained;
use objc2_core_video::{CVPixelBuffer, CVPixelBufferPool};
use std::{
    sync::{
        Arc, Mutex,
        atomic::Ordering,
        mpsc::{self, Receiver, SyncSender, TrySendError},
    },
    thread::{self, JoinHandle},
    time::Instant,
};
use tungstn_media::{
    CodecConfigEpoch, EncodedAccessUnit, EncodedFrameType, MediaTimestamp, ScreenShareStageTiming,
    VideoCodec,
};

struct PendingFrame {
    buffer: ffi::InputBuffer,
    timestamp: u64,
    force: bool,
    fps: u32,
    started: Instant,
    output: Arc<EncoderOutput>,
}

impl Drop for PendingFrame {
    fn drop(&mut self) {
        // Every accepted input owns exactly one pending count, including queue
        // cancellation, native failure and thread unwind. Never release by time.
        self.output.stats.pending.fetch_sub(1, Ordering::AcqRel);
    }
}

enum Command {
    Frame(PendingFrame),
    Rate(u64, u32, SyncSender<Result<ffi::Pool, MacCaptureError>>),
    Complete(SyncSender<()>),
}

struct PacketState {
    config: EncoderConfig,
    epoch: CodecConfigEpoch,
    parameter_sets: Option<Vec<Vec<u8>>>,
}

impl PacketState {
    fn access_unit(
        &mut self,
        packet: ffi::Packet,
        timestamp: u64,
    ) -> Result<EncodedAccessUnit, MacCaptureError> {
        let sets = validate_h264_annex_b(&packet.bytes, packet.keyframe)?;
        if packet.keyframe {
            if self
                .parameter_sets
                .as_ref()
                .is_some_and(|previous| previous != &sets)
            {
                self.epoch = CodecConfigEpoch::new(
                    self.epoch
                        .get()
                        .checked_add(1)
                        .ok_or(MacCaptureError::InvalidConfiguration)?,
                );
            }
            self.parameter_sets = Some(sets);
        } else if self.parameter_sets.is_none() {
            return Err(crate::BitstreamError::InvalidH264.into());
        }
        EncodedAccessUnit::new(
            self.config.codec,
            packet.bytes,
            MediaTimestamp::from_micros(timestamp),
            if packet.keyframe {
                EncodedFrameType::Key
            } else {
                EncodedFrameType::Delta
            },
            self.config.resolution,
            self.epoch,
        )
        .map_err(|_| crate::BitstreamError::InvalidSample.into())
    }
}

pub(crate) struct FfmpegEncoder {
    pub config: EncoderConfig,
    commands: Option<SyncSender<Command>>,
    thread: Option<JoinHandle<()>>,
    pool: CFRetained<CVPixelBufferPool>,
    output: Arc<EncoderOutput>,
    submit_timing: ScreenShareStageTiming,
    completion_timing: Arc<Mutex<ScreenShareStageTiming>>,
    last_timestamp: Option<u64>,
}

impl FfmpegEncoder {
    pub(crate) fn open(
        config: EncoderConfig,
        output: Arc<EncoderOutput>,
        epoch: CodecConfigEpoch,
    ) -> Result<Self, MacCaptureError> {
        if !config.is_valid() {
            return Err(MacCaptureError::InvalidConfiguration);
        }
        if config.codec != VideoCodec::H264 {
            return Err(MacCaptureError::EncoderUnavailable);
        }
        let (commands, receiver) = mpsc::sync_channel(MAX_IN_FLIGHT);
        let (ready, opened) = mpsc::sync_channel(1);
        let completion_timing = Arc::new(Mutex::new(ScreenShareStageTiming::default()));
        let thread_output = output.clone();
        let timing = completion_timing.clone();
        let thread = thread::Builder::new()
            .name("ffmpeg-videotoolbox".into())
            .spawn(move || {
                let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    // The outer pool also covers early setup/receiver failures;
                    // per-command pools below bound references during long runs.
                    autoreleasepool(|_| {
                        run(config, epoch, &thread_output, &timing, ready, receiver)
                    });
                }));
                if result.is_err() {
                    thread_output.fail(MacCaptureError::EncoderUnavailable);
                }
            })
            .map_err(|_| MacCaptureError::EncoderUnavailable)?;
        let pool = match opened
            .recv()
            .unwrap_or(Err(MacCaptureError::EncoderUnavailable))
        {
            Ok(pool) => pool.0,
            Err(error) => {
                drop(commands);
                let _ = thread.join();
                return Err(error);
            }
        };
        Ok(Self {
            config,
            commands: Some(commands),
            thread: Some(thread),
            pool,
            output,
            submit_timing: ScreenShareStageTiming::default(),
            completion_timing,
            last_timestamp: None,
        })
    }

    fn sender(&self) -> Result<&SyncSender<Command>, MacCaptureError> {
        if let Some(error) = self
            .output
            .error
            .lock()
            .expect("encoder error mutex poisoned")
            .clone()
        {
            return Err(error);
        }
        if self.output.stopped.load(Ordering::Acquire) {
            return Err(MacCaptureError::Cancelled);
        }
        self.commands
            .as_ref()
            .ok_or(MacCaptureError::EncoderUnavailable)
    }

    pub(crate) fn pixel_buffer_pool(&self) -> CFRetained<CVPixelBufferPool> {
        self.pool.clone()
    }

    pub(crate) fn set_rate(&mut self, bitrate: u64, fps: u32) -> Result<(), MacCaptureError> {
        if !EncoderConfig::valid_rate(bitrate, fps) {
            return Err(MacCaptureError::InvalidConfiguration);
        }
        let (reply, response) = mpsc::sync_channel(1);
        self.sender()?
            .send(Command::Rate(bitrate, fps, reply))
            .map_err(|_| MacCaptureError::EncoderUnavailable)?;
        // Acknowledge the actual live property change and obtain the new ideal
        // pool before capture allocates its next snapshot. Old buffers keep their
        // own retains, even if VideoToolbox replaces the pool.
        self.pool = response
            .recv()
            .map_err(|_| MacCaptureError::EncoderUnavailable)??
            .0;
        self.config.bitrate_bps = bitrate;
        self.config.fps_millihertz = fps;
        Ok(())
    }

    pub(crate) fn encode(
        &mut self,
        buffer: &CVPixelBuffer,
        timestamp: u64,
        force: bool,
    ) -> Result<bool, MacCaptureError> {
        self.sender()?;
        if timestamp > i64::MAX as u64 || self.last_timestamp.is_some_and(|last| timestamp <= last)
        {
            return Err(MacCaptureError::InvalidConfiguration);
        }
        if !self.output.can_admit() {
            self.output.stats.dropped.fetch_add(1, Ordering::Relaxed);
            return Ok(false);
        }
        let requested = self.output.force_keyframe.swap(false, Ordering::AcqRel);
        let recovery = self.output.frames.take_keyframe_request();
        let started = Instant::now();
        self.output.stats.pending.fetch_add(1, Ordering::AcqRel);
        let input = PendingFrame {
            buffer: ffi::InputBuffer::retain(buffer),
            timestamp,
            force: force || requested || recovery,
            fps: self.config.fps_millihertz,
            started,
            output: self.output.clone(),
        };
        let result = self
            .commands
            .as_ref()
            .expect("live encoder sender")
            .try_send(Command::Frame(input));
        record_timing(
            &mut self.submit_timing,
            started.elapsed(),
            self.config.fps_millihertz,
        );
        match result {
            Ok(()) => {
                self.last_timestamp = Some(timestamp);
                self.output.stats.submitted.fetch_add(1, Ordering::Relaxed);
                Ok(true)
            }
            Err(error) => {
                if force || requested || recovery {
                    self.output.force_keyframe.store(true, Ordering::Release);
                }
                self.output.stats.dropped.fetch_add(1, Ordering::Relaxed);
                match error {
                    TrySendError::Full(_) => Ok(false),
                    TrySendError::Disconnected(_) => Err(MacCaptureError::EncoderUnavailable),
                }
            }
        }
    }

    pub(crate) fn complete(&self) -> Result<(), MacCaptureError> {
        let (reply, response) = mpsc::sync_channel(1);
        self.sender()?
            .send(Command::Complete(reply))
            .map_err(|_| MacCaptureError::EncoderUnavailable)?;
        response
            .recv()
            .map_err(|_| MacCaptureError::EncoderUnavailable)
    }

    pub(crate) fn timings(&self) -> (ScreenShareStageTiming, ScreenShareStageTiming) {
        (
            self.submit_timing,
            *self
                .completion_timing
                .lock()
                .expect("encoder timing mutex poisoned"),
        )
    }
}

impl Drop for FfmpegEncoder {
    fn drop(&mut self) {
        // Closing the sole sender drains accepted work; join keeps every native
        // owner alive until the codec and its callbacks are quiescent.
        self.commands.take();
        if let Some(thread) = self.thread.take()
            && thread.join().is_err()
        {
            self.output.fail(MacCaptureError::EncoderUnavailable);
        }
    }
}

fn run(
    config: EncoderConfig,
    epoch: CodecConfigEpoch,
    output: &Arc<EncoderOutput>,
    timing: &Mutex<ScreenShareStageTiming>,
    ready: SyncSender<Result<ffi::Pool, MacCaptureError>>,
    receiver: Receiver<Command>,
) {
    let setup = autoreleasepool(|_| {
        let codec = ffi::Codec::open(config)?;
        let pool = codec.pool()?;
        Ok::<_, MacCaptureError>((codec, pool))
    });
    let (mut codec, pool) = match setup {
        Ok(value) => value,
        Err(error) => {
            output.fail(error.clone());
            let _ = ready.send(Err(error));
            return;
        }
    };
    if ready.send(Ok(pool)).is_err() {
        return;
    }
    let mut state = PacketState {
        config,
        epoch,
        parameter_sets: None,
    };
    for command in receiver {
        let result = autoreleasepool(|_| match command {
            Command::Frame(frame) => encode_frame(&mut codec, &mut state, timing, &frame),
            Command::Rate(bitrate, fps, reply) => {
                let result = codec.set_rate(bitrate, fps);
                let error = result.as_ref().err().cloned();
                let _ = reply.send(result);
                error.map_or(Ok(()), Err)
            }
            Command::Complete(reply) => {
                let _ = reply.send(());
                Ok(())
            }
        });
        if let Err(error) = result {
            output.fail(error);
            break;
        }
    }
    // Explicitly drain temporary ObjC references created during native teardown.
    autoreleasepool(|_| drop(codec));
}

fn encode_frame(
    codec: &mut ffi::Codec,
    state: &mut PacketState,
    timing: &Mutex<ScreenShareStageTiming>,
    frame: &PendingFrame,
) -> Result<(), MacCaptureError> {
    let packet = codec.encode(&frame.buffer, frame.timestamp, frame.force)?;
    record_timing(
        &mut timing.lock().expect("encoder timing mutex poisoned"),
        frame.started.elapsed(),
        frame.fps,
    );
    let Some(packet) = packet else {
        frame.output.stats.dropped.fetch_add(1, Ordering::Relaxed);
        // VideoToolbox may skip an input to meet its bitrate budget. It has not
        // emitted a reference frame that transport then lost, so its following
        // deltas still reference delivered frames. Forcing an IDR after every
        // native skip makes rate pressure worse and can starve all delta output.
        // Preserve an actual key request if the requested input itself dropped.
        if frame.force {
            frame.output.force_keyframe.store(true, Ordering::Release);
        }
        return Ok(());
    };
    let unit = state.access_unit(packet, frame.timestamp)?;
    frame.output.deliver(unit);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{PacketState, ffi};
    use bytes::Bytes;
    use tungstn_media::{CodecConfigEpoch, VideoCodec, VideoResolution, codec::EncoderConfig};

    fn key(level: u8) -> ffi::Packet {
        ffi::Packet {
            keyframe: true,
            bytes: Bytes::from(vec![
                0, 0, 0, 1, 0x67, 0x42, 0xe0, level, 0, 0, 0, 1, 0x68, 0x80, 0, 0, 0, 1, 0x65, 0x88,
            ]),
        }
    }

    #[test]
    fn parameter_changes_advance_epoch_without_rewriting_source_timestamps() {
        let mut state = PacketState {
            config: EncoderConfig {
                codec: VideoCodec::H264,
                resolution: VideoResolution::new(1280, 720).expect("resolution"),
                bitrate_bps: 4_000_000,
                fps_millihertz: 59_940,
            },
            epoch: CodecConfigEpoch::INITIAL,
            parameter_sets: None,
        };
        let initial = state.access_unit(key(31), 1_000_017).expect("initial key");
        assert_eq!(initial.timestamp().as_micros(), 1_000_017);
        assert_eq!(initial.codec_config_epoch(), CodecConfigEpoch::INITIAL);
        assert_eq!(
            state
                .access_unit(key(31), 1_033_389)
                .expect("same sets")
                .codec_config_epoch(),
            CodecConfigEpoch::INITIAL
        );
        let changed = state.access_unit(key(32), 2_117_771).expect("new sets");
        assert_eq!(
            changed.codec_config_epoch().get(),
            CodecConfigEpoch::INITIAL.get() + 1
        );
        let delta = state
            .access_unit(
                ffi::Packet {
                    keyframe: false,
                    bytes: Bytes::from_static(&[0, 0, 1, 0x41, 0x88]),
                },
                2_134_454,
            )
            .expect("delta");
        assert_eq!(delta.timestamp().as_micros(), 2_134_454);
        assert_eq!(delta.codec_config_epoch(), changed.codec_config_epoch());
    }
}
