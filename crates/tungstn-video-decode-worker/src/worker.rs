use std::{
    collections::HashMap,
    io,
    os::fd::{AsFd, OwnedFd},
    path::Path,
    time::Instant,
};
use tungstn_media_presentation_protocol::{
    PRESENTATION_PROTOCOL_VERSION,
    decode::{self, Event, Operation, Request, Response},
    leases::LeaseBudget,
    linux::{Color, Frame, Preparation, Surface},
    transport,
};

use crate::ffi::{self, Decoded, Decoder};

struct Session {
    generation: u64,
    decoder: Decoder,
    cpu_output: bool,
    upload_available: bool,
    upload_only: bool,
    preparation_unavailable: Option<(u32, u32, u32)>,
    inputs: HashMap<u64, (u32, u64)>,
    pending_bytes: u64,
    frames: HashMap<u64, (Decoded, u64)>,
    diagnostics: decode::Diagnostics,
    budget: LeaseBudget,
    next_token: u64,
    keyframe_required: bool,
}

pub(crate) fn run(path: &Path, nonce: [u8; 16]) -> Result<(), Box<dyn std::error::Error>> {
    let socket = transport::connect(path)?;
    let mut session: Option<Session> = None;
    let mut last_request = 0;
    loop {
        let (request, mut fds) = match transport::receive::<Request>(&socket) {
            Ok(request) => request,
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                transport::wait_readable(&socket, 50)?;
                continue;
            }
            Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => break,
            Err(error) => return Err(error.into()),
        };
        if request.version != decode::VERSION
            || !tungstn_media_presentation_protocol::nonce_matches(&request.nonce, &nonce)
            || request.generation == 0
            || request.request_id <= last_request
            || request.request_id > i64::MAX as u64
        {
            return Err("invalid decoder request identity".into());
        }
        last_request = request.request_id;
        if !matches!(
            request.operation,
            Operation::Input { .. } | Operation::Upload { .. }
        ) && !fds.is_empty()
        {
            return Err("unexpected decoder handles".into());
        }
        let result: Result<Event, String> = match &request.operation {
            Operation::Configure {
                codec,
                backend,
                device,
                cpu_output,
                upload_device,
            } => {
                if session.is_some() {
                    Err("reset/close the existing decoder before reconfiguring".into())
                } else if !matches!(codec.as_str(), "h264" | "av1" | "hevc" | "vp8" | "vp9") {
                    Err("unsupported codec".into())
                } else {
                    Decoder::new(codec, backend, device).map(|mut decoder| {
                        // Upload is independent of decode support; failure retains CPU output.
                        let upload_available = upload_device
                            .as_ref()
                            .is_some_and(|device| decoder.upload_device(device).is_ok());
                        let mut active = Session::new(request.generation, decoder);
                        active.cpu_output = *cpu_output;
                        active.upload_available = upload_available;
                        active.diagnostics.preparation_failures =
                            u64::from(upload_device.is_some() && !upload_available);
                        session = Some(active);
                        Event::Configured {
                            backend: backend.clone(),
                        }
                    })
                }
            }
            Operation::ConfigureUpload { device } => {
                if session.is_some() {
                    Err("upload session is already configured".into())
                } else {
                    Decoder::uploader().and_then(|mut decoder| {
                        if let Some(device) = device {
                            decoder.upload_device(device)?;
                        }
                        let mut active = Session::new(request.generation, decoder);
                        active.upload_only = true;
                        active.upload_available = device.is_some();
                        active.keyframe_required = false;
                        session = Some(active);
                        Ok(Event::Configured {
                            backend: "upload".into(),
                        })
                    })
                }
            }
            Operation::Close => break,
            operation => match &mut session {
                Some(active) if active.generation == request.generation => {
                    active.handle(operation, &request, &socket, &mut fds)
                }
                _ => Err("decoder generation is not configured".into()),
            },
        };
        if let Some(active) = &mut session {
            let (leases, bytes) = active.budget.live();
            active.diagnostics.live_leases = leases as u64;
            active.diagnostics.live_bytes = bytes;
            active.diagnostics.live_fds = active.frames.values().map(|(_, fds)| *fds).sum();
            active.diagnostics.waiting_for_keyframe = active.keyframe_required;
            respond(
                &socket,
                &request,
                Event::Diagnostics {
                    stats: active.diagnostics.clone(),
                },
                &[],
            )?;
        }
        let event = result.unwrap_or_else(|message| Event::Error {
            message,
            needs_keyframe: true,
        });
        respond(&socket, &request, event, &[])?;
    }
    // On disconnect this process exits; the parent invalidates every native-buffer generation.
    // It must not continue presenting descriptors from an exited worker.
    Ok(())
}

impl Session {
    fn new(generation: u64, decoder: Decoder) -> Self {
        Self {
            generation,
            decoder,
            cpu_output: false,
            upload_available: false,
            upload_only: false,
            preparation_unavailable: None,
            inputs: HashMap::new(),
            pending_bytes: 0,
            frames: HashMap::new(),
            diagnostics: decode::Diagnostics::default(),
            budget: LeaseBudget::default(),
            next_token: 0,
            keyframe_required: true,
        }
    }

    fn handle(
        &mut self,
        operation: &Operation,
        request: &Request,
        socket: &OwnedFd,
        fds: &mut Vec<OwnedFd>,
    ) -> Result<Event, String> {
        match operation {
            Operation::Input {
                size,
                rtp_timestamp,
                keyframe,
            } => {
                if self.upload_only {
                    return Err("compressed input is not valid in an upload session".into());
                }
                if *size == 0 || *size > decode::MAX_INPUT_BYTES || fds.len() != 1 {
                    return Err("invalid compressed input bounds".into());
                }
                if self.keyframe_required && !keyframe {
                    return Err("waiting for a keyframe".into());
                }
                if self.inputs.len() >= decode::MAX_PENDING_INPUTS
                    || *size > decode::MAX_PENDING_BYTES.saturating_sub(self.pending_bytes)
                {
                    self.reset();
                    return Err(
                        "decoder input association budget exceeded; keyframe required".into(),
                    );
                }
                let data = transport::read_pixels(fds.remove(0), *size)
                    .map_err(|error| error.to_string())?;
                self.diagnostics.inputs += 1;
                let mut result = self.decoder.send(Some(&data), request.request_id as i64);
                if result == ffi::AGAIN {
                    self.drain(socket, request)?;
                    result = self.decoder.send(Some(&data), request.request_id as i64);
                }
                if result < 0 {
                    self.diagnostics.decode_failures += 1;
                    self.reset();
                    return Err(ffi::error_string(result));
                }
                self.keyframe_required = false;
                self.pending_bytes += size;
                self.inputs
                    .insert(request.request_id, (*rtp_timestamp, *size));
                if let Err(error) = self.drain(socket, request) {
                    self.reset();
                    return Err(error);
                }
                Ok(Event::Accepted)
            }
            Operation::Upload { frame } => {
                if !self.upload_only {
                    return Err("upload requires a presentation session".into());
                }
                let Surface::CpuI420 { size } = frame.surface else {
                    return Err("upload requires planar CPU pixels".into());
                };
                frame
                    .validate(&request.nonce, fds.len())
                    .map_err(str::to_owned)?;
                if frame.generation != self.generation {
                    return Err("stale upload generation".into());
                }
                // Admission precedes copying pixels or allocating an AVFrame.
                if self.frames.len() >= 3 {
                    self.drop_output(socket, request, request.request_id)
                        .map_err(|e| e.to_string())?;
                } else {
                    let pixels =
                        transport::read_pixels(fds.remove(0), size).map_err(|e| e.to_string())?;
                    let decoded = Decoded::i420(&pixels, frame)?;
                    self.output(decoded, socket, request, request.request_id, 0)?;
                }
                Ok(Event::Accepted)
            }
            Operation::Release { token } => {
                self.frames.remove(token);
                self.budget.release(self.generation, *token);
                Ok(Event::Accepted)
            }
            Operation::Reset => {
                self.reset();
                self.keyframe_required = !self.upload_only;
                Ok(Event::Reset)
            }
            Operation::SetCpuOutput => {
                self.cpu_output = true;
                Ok(Event::Accepted)
            }
            Operation::Flush => {
                let mut result = self.decoder.send(None, 0);
                if result == ffi::AGAIN {
                    self.drain(socket, request)?;
                    result = self.decoder.send(None, 0);
                }
                if result < 0 && result != ffi::EOF {
                    return Err(ffi::error_string(result));
                }
                self.drain(socket, request)?;
                Ok(Event::Flushed)
            }
            _ => Err("invalid decoder operation".into()),
        }
    }

    fn drop_output(
        &mut self,
        socket: &OwnedFd,
        request: &Request,
        input_id: u64,
    ) -> io::Result<()> {
        self.diagnostics.dropped += 1;
        respond(socket, request, Event::Dropped { input_id }, &[])
    }

    fn reset(&mut self) {
        self.decoder.reset();
        self.inputs.clear();
        self.pending_bytes = 0;
        self.keyframe_required = true;
        self.preparation_unavailable = None;
        // Exported frame owners survive reset until their explicit release.
    }

    fn drain(&mut self, socket: &OwnedFd, request: &Request) -> Result<(), String> {
        loop {
            let decoded = match self.decoder.receive() {
                Ok(frame) => frame,
                Err(ffi::AGAIN | ffi::EOF) => return Ok(()),
                Err(error) => {
                    self.diagnostics.decode_failures += 1;
                    return Err(ffi::error_string(error));
                }
            };
            self.diagnostics.decoded += 1;
            self.diagnostics.hardware_decoded = Some(decoded.info.hardware != 0);
            let input_id = u64::try_from(decoded.info.input_id)
                .map_err(|_| "decoder output has no input association")?;
            let (rtp_timestamp, input_bytes) = self
                .inputs
                .remove(&input_id)
                .ok_or("decoder output has unknown input association")?;
            self.pending_bytes -= input_bytes;
            self.output(decoded, socket, request, input_id, rtp_timestamp)?;
        }
    }

    fn output(
        &mut self,
        mut decoded: Decoded,
        socket: &OwnedFd,
        request: &Request,
        input_id: u64,
        rtp_timestamp: u32,
    ) -> Result<(), String> {
        if self.frames.len() >= 3 {
            self.drop_output(socket, request, input_id)
                .map_err(|e| e.to_string())?;
            return Ok(());
        } // Drop presentation only, after decoding references.
        let started = Instant::now();
        let hardware = decoded.info.hardware != 0;
        if !hardware
            && u64::from(decoded.info.width) * u64::from(decoded.info.height)
                > tungstn_media_presentation_protocol::linux::MAX_CPU_PIXELS
        {
            self.diagnostics.preparation_failures += 1;
            self.drop_output(socket, request, input_id)
                .map_err(|e| e.to_string())?;
            return Ok(());
        }
        let mut preparation = Preparation::Direct;
        let mut exported = if !self.cpu_output && hardware {
            match decoded.export() {
                Ok(surface) => Some(surface),
                Err(_) => {
                    self.diagnostics.export_failures += 1;
                    None
                }
            }
        } else {
            None
        };
        let surface_key = (
            decoded.info.width,
            decoded.info.height,
            decoded.info.source_fourcc,
        );
        if exported.is_none()
            && !self.cpu_output
            && (hardware || self.upload_available)
            && self.preparation_unavailable != Some(surface_key)
        {
            if self.decoder.prepare(&mut decoded).is_ok() {
                exported = decoded.export().ok();
                preparation = if hardware {
                    Preparation::GpuConversion
                } else {
                    Preparation::CpuUpload
                };
            }
            if exported.is_none() {
                self.preparation_unavailable = Some(surface_key);
                self.diagnostics.preparation_failures += 1;
            }
        }
        let (surface, fds, preparation) = if let Some((surface, fds)) = exported {
            (surface, fds, preparation)
        } else {
            // User-selected source cadence is preserved. Queue and lease pressure bound
            // work without a fixed software, upload, or readback frame-rate ceiling.
            let pixels = decoded
                .pixels()
                .and_then(|pixels| transport::sealed_pixels(&pixels).map(|fd| (pixels.len(), fd)));
            let (size, fd) = match pixels {
                Ok(prepared) => prepared,
                Err(_) => {
                    self.diagnostics.preparation_failures += 1;
                    self.drop_output(socket, request, input_id)
                        .map_err(|e| e.to_string())?;
                    return Ok(());
                }
            };
            (
                Surface::CpuI420 { size: size as u64 },
                vec![OwnedFd::from(fd)],
                if hardware {
                    Preparation::CpuReadback
                } else {
                    Preparation::CpuFrame
                },
            )
        };
        self.next_token = self
            .next_token
            .checked_add(1)
            .ok_or("frame token exhausted")?;
        let info = &decoded.info;
        let frame = Frame {
            version: PRESENTATION_PROTOCOL_VERSION,
            nonce: request.nonce,
            generation: self.generation,
            token: self.next_token,
            track_id: "decoder".into(),
            width: info.width,
            height: info.height,
            visible: [
                info.visible_x,
                info.visible_y,
                info.visible_width,
                info.visible_height,
            ],
            rotation: 0,
            color: Color {
                primaries: info.primaries as u8,
                transfer: info.transfer as u8,
                matrix: info.matrix as u8,
                full_range: match info.range {
                    1 => Some(false),
                    2 => Some(true),
                    _ => None,
                },
            },
            source_pixel_format: info.source_fourcc,
            preparation,
            preparation_us: u32::try_from(started.elapsed().as_micros()).unwrap_or(u32::MAX),
            webrtc_deadline_us: 0,
            webrtc_clock_us: 0,
            decode_monotonic_us: transport::monotonic_us(),
            decode_epoch_us: 0,
            surface,
        };
        let bytes = match frame.validate(&request.nonce, fds.len()) {
            Ok(bytes) => bytes,
            Err(_) => {
                self.diagnostics.preparation_failures += 1;
                self.cpu_output = true;
                self.drop_output(socket, request, input_id)
                    .map_err(|e| e.to_string())?;
                return Ok(());
            }
        };
        if !self
            .budget
            .reserve(self.generation, self.next_token, "decoder", bytes)
        {
            self.drop_output(socket, request, input_id)
                .map_err(|e| e.to_string())?;
            return Ok(());
        }
        // Register ownership before publishing the descriptors. A release cannot race reuse.
        let retained_fds = if matches!(&frame.surface, Surface::DmaBuf { .. }) {
            fds.len() as u64
        } else {
            0
        };
        self.frames.insert(self.next_token, (decoded, retained_fds));
        self.diagnostics.outputs += 1;
        let event = Event::Output {
            input_id,
            rtp_timestamp,
            hardware_decoded: hardware,
            frame,
        };
        let rights = fds.iter().map(AsFd::as_fd).collect::<Vec<_>>();
        if let Err(error) = respond(socket, request, event, &rights) {
            self.frames.remove(&self.next_token);
            self.budget.release(self.generation, self.next_token);
            return Err(error.to_string());
        }
        Ok(())
    }
}

fn respond(
    socket: &OwnedFd,
    request: &Request,
    event: Event,
    fds: &[std::os::fd::BorrowedFd<'_>],
) -> io::Result<()> {
    // Output and control queues are kernel-bounded. A nonreading parent fails this worker
    // instead of allowing a synchronous SDK call to wait indefinitely.
    transport::send(
        socket,
        &Response {
            version: decode::VERSION,
            nonce: request.nonce,
            generation: request.generation,
            request_id: request.request_id,
            event,
        },
        fds,
    )
}
