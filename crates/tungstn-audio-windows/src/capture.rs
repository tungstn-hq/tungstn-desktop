#![allow(
    unsafe_code,
    reason = "audited WASAPI activation callback, PCM buffer access, and event ownership"
)]
use crate::{
    ClockContinuityDetector, Framer, ScreenAudioCaptureTarget, ScreenAudioError,
    ScreenAudioPcmFrame,
    native::{self, Process, Runtime},
};
use std::{
    mem::ManuallyDrop,
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    thread::JoinHandle,
    time::{Duration, Instant},
};
use tokio::sync::{mpsc, oneshot};
use windows::{
    Win32::{
        Foundation::{HANDLE, WAIT_OBJECT_0, WAIT_TIMEOUT},
        Media::Audio::*,
        System::{
            Com::{
                BLOB, IAgileObject,
                StructuredStorage::{
                    PROPVARIANT, PROPVARIANT_0, PROPVARIANT_0_0, PROPVARIANT_0_0_0,
                },
            },
            Threading::{CreateEventW, WaitForSingleObject},
            Variant::VT_BLOB,
        },
    },
    core::{HRESULT, Interface, Ref, implement},
};

pub struct ScreenAudioCaptureSession {
    stop: Arc<AtomicBool>,
    receiver: mpsc::Receiver<ScreenAudioPcmFrame>,
    thread: Option<JoinHandle<Result<(), ScreenAudioError>>>,
}
impl ScreenAudioCaptureSession {
    pub async fn start(target: ScreenAudioCaptureTarget) -> Result<Self, ScreenAudioError> {
        let stop = Arc::new(AtomicBool::new(false));
        let stopped = stop.clone();
        let (sender, receiver) = mpsc::channel(8);
        let (ready, initialized) = oneshot::channel();
        let thread = std::thread::Builder::new()
            .name("windows-source-audio".into())
            .spawn(move || run(target, &stopped, sender, ready))
            .map_err(|e| ScreenAudioError::Native(e.to_string()))?;
        let mut session = Self {
            stop,
            receiver,
            thread: Some(thread),
        };
        match tokio::time::timeout(Duration::from_secs(3), initialized).await {
            Ok(Ok(Ok(()))) => Ok(session),
            other => {
                let error = match other {
                    Ok(Ok(Err(error))) => error,
                    _ => ScreenAudioError::Timeout,
                };
                let _ = session.stop().await;
                Err(error)
            }
        }
    }
    pub async fn recv(&mut self) -> Option<ScreenAudioPcmFrame> {
        self.receiver.recv().await
    }
    pub async fn stop(&mut self) -> Result<(), ScreenAudioError> {
        self.stop.store(true, Ordering::Release);
        if let Some(thread) = self.thread.take() {
            tokio::task::spawn_blocking(move || {
                thread
                    .join()
                    .map_err(|_| ScreenAudioError::Native("audio thread failed".into()))?
            })
            .await
            .map_err(|_| ScreenAudioError::Native("audio join failed".into()))??;
        }
        Ok(())
    }
}
impl Drop for ScreenAudioCaptureSession {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
    }
}

#[implement(IActivateAudioInterfaceCompletionHandler, IAgileObject)]
struct Completion {
    sender: std::sync::mpsc::SyncSender<Result<IAudioClient, ScreenAudioError>>,
    // The callback owns the parameter storage through activation completion,
    // including when the capture thread times out or is cancelled.
    _params: std::ptr::NonNull<AUDIOCLIENT_ACTIVATION_PARAMS>,
}
impl Drop for Completion {
    fn drop(&mut self) {
        // SAFETY: _params came from Box::into_raw and the final COM release ends
        // activation ownership. No other code frees the allocation.
        unsafe { drop(Box::from_raw(self._params.as_ptr())) };
    }
}
impl windows::Win32::System::Com::IAgileObject_Impl for Completion_Impl {}
impl IActivateAudioInterfaceCompletionHandler_Impl for Completion_Impl {
    fn ActivateCompleted(
        &self,
        operation: Ref<'_, IActivateAudioInterfaceAsyncOperation>,
    ) -> windows::core::Result<()> {
        let result = (|| -> Result<IAudioClient, ScreenAudioError> {
            let operation = operation.ok()?;
            let mut status = HRESULT(0);
            let mut object = None;
            // SAFETY: callback supplies a live operation and writable owned interface output.
            unsafe {
                operation.GetActivateResult(&mut status, &mut object)?;
            }
            status.ok()?;
            Ok(object.ok_or(ScreenAudioError::SourceExpired)?.cast()?)
        })();
        let _ = self.sender.try_send(result);
        Ok(())
    }
}
fn activate(
    target: &ScreenAudioCaptureTarget,
    stop: &AtomicBool,
) -> Result<IAudioClient, ScreenAudioError> {
    let params = Box::new(AUDIOCLIENT_ACTIVATION_PARAMS {
        ActivationType: AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
        Anonymous: AUDIOCLIENT_ACTIVATION_PARAMS_0 {
            ProcessLoopbackParams: AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS {
                TargetProcessId: target.identity.pid,
                ProcessLoopbackMode: if target.identity.exclude {
                    PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE
                } else {
                    PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE
                },
            },
        },
    });
    let params = std::ptr::NonNull::new(Box::into_raw(params)).expect("Box has a non-null address");
    // Borrowed BLOB: PROPVARIANT must not free the Box's memory. The completion
    // handler owns it even if activation outlives our bounded wait.
    let variant = ManuallyDrop::new(PROPVARIANT {
        Anonymous: PROPVARIANT_0 {
            Anonymous: ManuallyDrop::new(PROPVARIANT_0_0 {
                vt: VT_BLOB,
                Anonymous: PROPVARIANT_0_0_0 {
                    blob: BLOB {
                        cbSize: std::mem::size_of::<AUDIOCLIENT_ACTIVATION_PARAMS>() as u32,
                        pBlobData: params.as_ptr().cast(),
                    },
                },
                ..Default::default()
            }),
        },
    });
    let (sender, receiver) = std::sync::mpsc::sync_channel(1);
    let callback: IActivateAudioInterfaceCompletionHandler = Completion {
        sender,
        _params: params,
    }
    .into();
    // SAFETY: exact activation BLOB and agile owned callback, no stack-backed data escapes.
    let _operation = unsafe {
        ActivateAudioInterfaceAsync(
            VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
            &IAudioClient::IID,
            Some(&*variant),
            &callback,
        )?
    };
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        if stop.load(Ordering::Acquire) || Instant::now() >= deadline {
            return Err(ScreenAudioError::Timeout);
        }
        match receiver.recv_timeout(Duration::from_millis(10)) {
            Ok(result) => return result,
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => (),
            Err(_) => return Err(ScreenAudioError::Timeout),
        }
    }
}
struct Running {
    client: IAudioClient,
    capture: IAudioCaptureClient,
    event: OwnedHandle,
}
impl Drop for Running {
    fn drop(&mut self) {
        // SAFETY: live owned client; stop before releasing capture service/event references.
        unsafe {
            let _ = self.client.Stop();
        }
    }
}
fn run(
    target: ScreenAudioCaptureTarget,
    stop: &AtomicBool,
    sender: mpsc::Sender<ScreenAudioPcmFrame>,
    ready: oneshot::Sender<Result<(), ScreenAudioError>>,
) -> Result<(), ScreenAudioError> {
    let _runtime = Runtime::new()?;
    let setup = (|| -> Result<_, ScreenAudioError> {
        if !native::supported() {
            return Err(ScreenAudioError::Unsupported);
        }
        let parents = native::processes()?;
        let expected_owner = parents.get(&std::process::id()).copied().unwrap_or(0);
        if target.identity.owner != expected_owner && target.identity.owner != std::process::id() {
            return Err(ScreenAudioError::OwnProcess);
        }
        let source = Process::open(target.identity.pid)?;
        let owner = Process::open(target.identity.owner)?;
        if source.started != target.identity.started
            || owner.started != target.identity.owner_started
            || !source.alive()
            || !owner.alive()
        {
            return Err(ScreenAudioError::SourceExpired);
        }
        if !target.identity.exclude
            && (native::in_tree(target.identity.pid, target.identity.owner, &parents)
                || native::in_tree(target.identity.owner, target.identity.pid, &parents))
        {
            return Err(ScreenAudioError::OwnProcess);
        }
        let client = activate(&target, stop)?;
        let format = WAVEFORMATEX {
            wFormatTag: 1,
            nChannels: 2,
            nSamplesPerSec: 48_000,
            nAvgBytesPerSec: 192_000,
            nBlockAlign: 4,
            wBitsPerSample: 16,
            cbSize: 0,
        };
        // SAFETY: fixed PCM format and shared-mode automatic conversion. OS handles
        // mix-format/device changes; a failed client is never replaced with system audio.
        unsafe {
            client.Initialize(
                AUDCLNT_SHAREMODE_SHARED,
                AUDCLNT_STREAMFLAGS_LOOPBACK
                    | AUDCLNT_STREAMFLAGS_EVENTCALLBACK
                    | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
                    | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY,
                0,
                0,
                &format,
                None,
            )?;
            let capture: IAudioCaptureClient = client.GetService()?;
            let raw = CreateEventW(None, false, false, None)?;
            let event = OwnedHandle::from_raw_handle(raw.0);
            client.SetEventHandle(HANDLE(event.as_raw_handle()))?;
            let buffer_frames = client.GetBufferSize()?.min(48_000);
            client.Start()?;
            Ok((
                Running {
                    client,
                    capture,
                    event,
                },
                buffer_frames,
                source,
                owner,
            ))
        }
    })();
    let (running, buffer_frames, source, owner) = match setup {
        Ok(value) => {
            let _ = ready.send(Ok(()));
            value
        }
        Err(error) => {
            let _ = ready.send(Err(error.clone()));
            return Err(error);
        }
    };
    let capture = &running.capture;
    let event = &running.event;
    let mut framer = Framer::default();
    let mut expected_position = None;
    let mut continuity = ClockContinuityDetector::default();
    let clock_start = Instant::now();
    let mut pcm_position = 0_u64;
    let mut timestamp_available = None;
    let mut last_packet = Instant::now();
    while !stop.load(Ordering::Acquire) {
        if !source.alive() || !owner.alive() {
            return Err(ScreenAudioError::SourceExpired);
        }
        // SAFETY: bounded wait on owned event; cancellation checked every 50 ms.
        let wait = unsafe { WaitForSingleObject(HANDLE(event.as_raw_handle()), 50) };
        if wait != WAIT_OBJECT_0 && wait != WAIT_TIMEOUT {
            return Err(ScreenAudioError::Native("audio event wait failed".into()));
        }
        if last_packet.elapsed() > Duration::from_secs(3) {
            return Err(ScreenAudioError::Timeout);
        }
        for _ in 0..64 {
            // SAFETY: capture client used only on its owner thread.
            if unsafe { capture.GetNextPacketSize()? } == 0 {
                break;
            }
            let (mut pointer, mut frames, mut flags, mut position, mut qpc) =
                (std::ptr::null_mut(), 0, 0, 0, 0);
            // SAFETY: valid writable output locations, buffer released before any fallible framing.
            unsafe {
                capture.GetBuffer(
                    &mut pointer,
                    &mut frames,
                    &mut flags,
                    Some(&mut position),
                    Some(&mut qpc),
                )?;
            }
            let packet = (|| -> Result<(Vec<i16>, u64), ScreenAudioError> {
                if frames == 0 || frames > buffer_frames {
                    return Err(ScreenAudioError::Native(format!(
                        "invalid packet frame count {frames}, capacity {buffer_frames}"
                    )));
                }
                if expected_position.is_some_and(|expected| expected != position)
                    || (continuity.is_anchored()
                        && flags & AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY.0 as u32 != 0)
                    || flags & AUDCLNT_BUFFERFLAGS_TIMESTAMP_ERROR.0 as u32 != 0
                {
                    return Err(ScreenAudioError::Native(format!(
                        "packet discontinuity: flags={flags}, position={position}, expected={expected_position:?}"
                    )));
                }
                // Virtual process loopback can return zero device/QPC positions
                // with no timestamp-error flag. Never treat those as a hardware
                // clock: use PCM counts against monotonic arrival for gap detection.
                // Publication still uses the shared SDK's audio clock.
                if timestamp_available.is_some_and(|available| available != (qpc != 0)) {
                    return Err(ScreenAudioError::Discontinuity);
                }
                timestamp_available = Some(qpc != 0);
                let observed_us = if qpc != 0 {
                    qpc / 10
                } else {
                    clock_start.elapsed().as_micros().min(u128::from(u64::MAX)) as u64
                };
                continuity.observe(pcm_position, observed_us)?;
                if position != 0 || expected_position.is_some() {
                    expected_position = position.checked_add(u64::from(frames));
                }
                pcm_position = pcm_position
                    .checked_add(u64::from(frames))
                    .ok_or(ScreenAudioError::Discontinuity)?;
                if flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32 != 0 {
                    return Ok((vec![0; frames as usize * 2], observed_us));
                }
                if pointer.is_null() {
                    return Err(ScreenAudioError::Discontinuity);
                }
                // SAFETY: WASAPI reports frames of our negotiated interleaved stereo i16 format.
                Ok((
                    unsafe {
                        std::slice::from_raw_parts(pointer.cast::<i16>(), frames as usize * 2)
                    }
                    .to_vec(),
                    observed_us,
                ))
            })();
            // SAFETY: exactly one release for the successful GetBuffer, including validation errors.
            unsafe {
                capture.ReleaseBuffer(frames)?;
            }
            let (samples, capture_timestamp_us) = packet?;
            framer.push(&samples, capture_timestamp_us, |frame| {
                sender
                    .try_send(frame)
                    .map_err(|_| ScreenAudioError::Discontinuity)
            })?;
            last_packet = Instant::now();
        }
    }
    Ok(())
}
