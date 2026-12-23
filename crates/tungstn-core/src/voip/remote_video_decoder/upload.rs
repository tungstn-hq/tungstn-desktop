//! Optional native upload for SDK software decoders. Calls run only on the presentation
//! thread. Compressed packets and decoder telemetry remain owned by the SDK.

use super::*;
use tungstn_media_presentation_protocol::linux::{Preparation, Surface};

#[derive(Default)]
pub(in crate::voip) struct SdkUploader {
    choices: Option<VecDeque<devices::Candidate>>,
    active: Option<UploadSession>,
}

struct UploadSession {
    process: Process,
    state: Arc<State>,
    last_token: u64,
}

impl Drop for UploadSession {
    fn drop(&mut self) {
        self.state.closed.store(true, Ordering::Release);
        self.state.wakeup.signal();
        // Process exit destroys the pool, so it cannot recycle a still-imported surface.
        // Exported DMA-BUF FDs retain the allocation through Electron's final release.
    }
}

impl SdkUploader {
    pub(in crate::voip) fn poll(&mut self) -> Result<(), String> {
        let result = self.active.as_mut().map_or(Ok(()), UploadSession::release);
        if result.is_err() {
            self.active = None;
        }
        result
    }

    pub(in crate::voip) fn upload(
        &mut self,
        source: &Frame,
        fds: &[OwnedFd],
    ) -> Result<Option<Arc<WorkerFrame>>, String> {
        let Some(binary) = worker_binary() else {
            return Ok(None);
        };
        if self.active.is_none() {
            let choices = self.choices.get_or_insert_with(|| {
                devices::candidates("upload")
                    .into_iter()
                    .filter(|candidate| candidate.backend == "vaapi")
                    .collect()
            });
            let Some(candidate) = choices.pop_front() else {
                return Ok(None);
            };
            self.active = Some(UploadSession::launch(&binary, &candidate.device)?);
        }
        let result = self
            .active
            .as_mut()
            .ok_or("upload session unavailable")?
            .upload(source, fds);
        match result {
            Ok(frame) => Ok(Some(frame)),
            Err(error) => {
                self.active = None;
                Err(error)
            }
        }
    }
}

impl UploadSession {
    fn launch(binary: &Path, device: &str) -> Result<Self, String> {
        let state =
            Arc::new(State::new(DecoderTelemetry::new()).map_err(|error| error.to_string())?);
        *state
            .backend
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = format!("vaapi {device}");
        let mut process = Process::connect(binary, &state)?;
        let request_id = process.send(
            Operation::ConfigureUpload {
                device: Some(device.into()),
            },
            &[],
        )?;
        match process.wait(&state, request_id)?.event {
            Event::Configured { .. } => Ok(Self {
                process,
                state,
                last_token: 0,
            }),
            Event::Error { message, .. } => Err(message),
            _ => Err("unexpected upload initialization response".into()),
        }
    }

    fn release(&mut self) -> Result<(), String> {
        let releases = std::mem::take(
            &mut self
                .state
                .queue
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .releases,
        );
        for token in releases {
            let id = self.process.send(Operation::Release { token }, &[])?;
            if !matches!(self.process.wait(&self.state, id)?.event, Event::Accepted) {
                return Err("unexpected upload release response".into());
            }
        }
        if self.state.cpu_output.load(Ordering::Acquire) {
            return Err("uploaded surface import failed; trying another device".into());
        }
        Ok(())
    }

    fn upload(&mut self, source: &Frame, fds: &[OwnedFd]) -> Result<Arc<WorkerFrame>, String> {
        self.release()?;
        let mut frame = source.clone();
        frame.nonce = self.process.nonce;
        frame.generation = self.process.generation;
        let rights = fds.iter().map(AsFd::as_fd).collect::<Vec<_>>();
        let id = self.process.send(
            Operation::Upload {
                frame: Box::new(frame),
            },
            &rights,
        )?;
        let started = Instant::now();
        let mut output = None;
        loop {
            if started.elapsed() > RESPONSE_TIMEOUT {
                return Err("native upload timed out".into());
            }
            let (response, fds) = match self.process.receive() {
                Ok(response) => response,
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                    let _ = transport::wait_readable(&self.process.socket, 5);
                    continue;
                }
                Err(error) => return Err(error.to_string()),
            };
            if response.request_id != id {
                return Err("unassociated upload response".into());
            }
            match response.event {
                Event::Diagnostics { .. } if fds.is_empty() => {}
                Event::Output {
                    input_id,
                    hardware_decoded: false,
                    mut frame,
                    ..
                } if input_id == id && output.is_none() => {
                    frame
                        .validate(&self.process.nonce, fds.len())
                        .map_err(str::to_owned)?;
                    if frame.generation != self.process.generation
                        || frame.token <= self.last_token
                        || (frame.width, frame.height, frame.visible)
                            != (source.width, source.height, source.visible)
                        || frame.preparation != Preparation::CpuUpload
                        || !matches!(frame.surface, Surface::DmaBuf { .. })
                    {
                        return Err("native upload unavailable; retaining CPU presentation".into());
                    }
                    self.last_token = frame.token;
                    frame.rotation = source.rotation;
                    frame.webrtc_deadline_us = source.webrtc_deadline_us;
                    frame.webrtc_clock_us = source.webrtc_clock_us;
                    frame.decode_monotonic_us = source.decode_monotonic_us;
                    frame.decode_epoch_us = source.decode_epoch_us;
                    output = Some(Arc::new(WorkerFrame {
                        descriptor: frame,
                        fds,
                        state: Arc::clone(&self.state),
                    }));
                }
                Event::Accepted if fds.is_empty() => {
                    return output.ok_or("upload produced no frame".into());
                }
                Event::Dropped { input_id } if fds.is_empty() && input_id == id => {}
                Event::Error { message, .. } => return Err(message),
                _ => return Err("unexpected upload response".into()),
            }
        }
    }
}
