#![cfg(target_os = "linux")]

use std::{
    io,
    os::fd::{AsFd, BorrowedFd, OwnedFd},
    process::{Child, Command, Stdio},
    thread,
    time::{Duration, Instant},
};
use tungstn_media_presentation_protocol::{
    PRESENTATION_PROTOCOL_VERSION,
    decode::{self, Event, Operation, Request, Response},
    linux::{Color, DRM_I420, Frame, Preparation, Surface, i420_size},
    transport,
};

// A 32x32 red constrained-baseline IDR, generated from a synthetic color source:
// ffmpeg -f lavfi -i color=red:s=32x32:r=30 -frames:v 1 -c:v libx264
//   -preset ultrafast -tune zerolatency -bsf:v filter_units=remove_types=6 -f h264 red.h264
const RED_IDR: &[u8] = &[
    0, 0, 0, 1, 0x67, 0x42, 0xc0, 0x0a, 0xda, 0x25, 0xb0, 0x11, 0, 0, 3, 0, 1, 0, 0, 3, 0, 0x3c,
    0x8f, 0x12, 0x26, 0xa0, 0, 0, 0, 1, 0x68, 0xce, 0x0f, 0xc8, 0, 0, 1, 0x65, 0x88, 0x84, 0x3a,
    0x11, 0x8a, 0, 2, 0x18, 0xf1, 0xc0, 0, 0x40, 0xf6, 0x38, 0, 8, 0x79, 0x49, 0xd7, 0x5e,
];

struct Worker {
    child: Child,
    _directory: tempfile::TempDir,
    socket: OwnedFd,
    request_id: u64,
    diagnostics: decode::Diagnostics,
    generation: u64,
}

impl Worker {
    fn launch() -> Self {
        let directory = tempfile::tempdir().expect("worker fixture setup or response failed");
        let path = directory.path().join("decoder.sock");
        let listener = transport::listen(&path).expect("worker fixture setup or response failed");
        let mut child = Command::new(env!("CARGO_BIN_EXE_tungstn-video-decode-worker"))
            .args(["--socket"])
            .arg(&path)
            .env_clear()
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .spawn()
            .expect("worker fixture setup or response failed");
        io::Write::write_all(&mut child.stdin.take().expect("piped stdin"), &[1; 16])
            .expect("nonce");
        let cmdline = std::fs::read(format!("/proc/{}/cmdline", child.id())).expect("worker argv");
        assert!(
            !cmdline
                .split(|byte| *byte == 0)
                .any(|arg| arg == b"--nonce")
        );
        let deadline = Instant::now() + Duration::from_secs(3);
        let socket = loop {
            match transport::accept_child(&listener, child.id()) {
                Ok(socket) => break socket,
                Err(error)
                    if error.kind() == io::ErrorKind::WouldBlock && Instant::now() < deadline =>
                {
                    thread::sleep(Duration::from_millis(2));
                }
                error => panic!("worker did not connect: {error:?}"),
            }
        };
        Self {
            child,
            _directory: directory,
            socket,
            request_id: 0,
            diagnostics: decode::Diagnostics::default(),
            generation: 7,
        }
    }

    fn command(
        &mut self,
        operation: Operation,
        fds: &[BorrowedFd<'_>],
    ) -> Vec<(Response, Vec<OwnedFd>)> {
        self.request_id += 1;
        transport::send(
            &self.socket,
            &Request {
                version: decode::VERSION,
                nonce: [1; 16],
                generation: self.generation,
                request_id: self.request_id,
                operation,
            },
            fds,
        )
        .expect("worker fixture setup or response failed");
        let deadline = Instant::now() + Duration::from_secs(3);
        let mut responses = Vec::new();
        loop {
            let (response, fds) = match transport::receive::<Response>(&self.socket) {
                Ok(response) => response,
                Err(error)
                    if error.kind() == io::ErrorKind::WouldBlock && Instant::now() < deadline =>
                {
                    transport::wait_readable(&self.socket, 5)
                        .expect("worker fixture setup or response failed");
                    continue;
                }
                error => panic!("missing worker response: {error:?}"),
            };
            assert_eq!(response.nonce, [1; 16]);
            assert_eq!(response.generation, self.generation);
            assert_eq!(response.request_id, self.request_id);
            if let Event::Diagnostics { stats } = response.event {
                assert!(fds.is_empty());
                self.diagnostics = stats;
                continue;
            }
            let terminal = !matches!(
                response.event,
                Event::Output { .. } | Event::Dropped { .. } | Event::Diagnostics { .. }
            );
            responses.push((response, fds));
            if terminal {
                return responses;
            }
        }
    }

    fn configure(&mut self, backend: &str, device: &str) -> Event {
        self.command(
            Operation::Configure {
                codec: "h264".into(),
                backend: backend.into(),
                device: device.into(),
                cpu_output: false,
                upload_device: None,
            },
            &[],
        )
        .pop()
        .expect("worker fixture setup or response failed")
        .0
        .event
    }

    fn decode(&mut self, rtp_timestamp: u32) -> (u64, Vec<(Response, Vec<OwnedFd>)>) {
        let packet =
            transport::sealed_pixels(RED_IDR).expect("worker fixture setup or response failed");
        let input_id = self.request_id + 1;
        let mut responses = self.command(
            Operation::Input {
                size: RED_IDR.len() as u64,
                rtp_timestamp,
                keyframe: true,
            },
            &[packet.as_fd()],
        );
        assert!(matches!(
            responses
                .last()
                .expect("worker fixture setup or response failed")
                .0
                .event,
            Event::Accepted
        ));
        responses.extend(self.command(Operation::Flush, &[]));
        assert!(matches!(
            responses
                .last()
                .expect("worker fixture setup or response failed")
                .0
                .event,
            Event::Flushed
        ));
        (input_id, responses)
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[test]
fn single_keyframe_outputs_immediately_without_flush_or_second_input() {
    let mut worker = Worker::launch();
    assert!(matches!(
        worker.configure("software", ""),
        Event::Configured { .. }
    ));
    let packet =
        transport::sealed_pixels(RED_IDR).expect("worker fixture setup or response failed");
    let expected_id = worker.request_id + 1;
    let responses = worker.command(
        Operation::Input {
            size: RED_IDR.len() as u64,
            rtp_timestamp: 123_456,
            keyframe: true,
        },
        &[packet.as_fd()],
    );
    assert!(matches!(
        responses
            .last()
            .expect("worker fixture setup or response failed")
            .0
            .event,
        Event::Accepted
    ));
    let mut output_token = None;
    for (response, fds) in responses {
        if let Event::Output {
            input_id,
            rtp_timestamp,
            hardware_decoded,
            frame,
        } = response.event
        {
            assert_eq!(input_id, expected_id);
            assert_eq!(rtp_timestamp, 123_456);
            assert!(!hardware_decoded);
            frame
                .validate(&[1; 16], fds.len())
                .expect("worker fixture setup or response failed");
            output_token = Some(frame.token);
        }
    }
    let token = output_token.expect("single keyframe must output immediately without flush");
    assert_eq!(worker.diagnostics.inputs, 1);
    assert_eq!(worker.diagnostics.decoded, 1);
    assert_eq!(worker.diagnostics.outputs, 1);
    assert!(matches!(
        worker.command(Operation::Release { token }, &[])[0].0.event,
        Event::Accepted
    ));
}

#[test]
fn software_output_keeps_timestamp_and_pixels_through_real_worker_ipc() {
    let mut worker = Worker::launch();
    assert!(matches!(
        worker.configure("software", ""),
        Event::Configured { .. }
    ));
    let (expected_id, frames) = worker.decode(u32::MAX - 90);
    let mut outputs = 0;
    for (response, mut fds) in frames {
        if let Event::Output {
            input_id,
            rtp_timestamp,
            hardware_decoded,
            frame,
        } = response.event
        {
            outputs += 1;
            assert_eq!(input_id, expected_id);
            assert_eq!(rtp_timestamp, u32::MAX - 90);
            assert!(
                !hardware_decoded,
                "CPU upload must not become hardware decode telemetry"
            );
            assert_eq!((frame.width, frame.height), (32, 32));
            frame
                .validate(&[1; 16], fds.len())
                .expect("worker fixture setup or response failed");
            let Surface::CpuI420 { size } = frame.surface else {
                panic!("software frame is not I420")
            };
            let pixels = transport::read_pixels(fds.remove(0), size)
                .expect("worker fixture setup or response failed");
            assert!(pixels[..1024].iter().all(|y| (80..=82).contains(y)));
            assert!(pixels[1024..1280].iter().all(|u| (89..=91).contains(u)));
            assert!(pixels[1280..].iter().all(|v| (239..=241).contains(v)));
            assert!(matches!(
                worker.command(Operation::Release { token: frame.token }, &[])[0]
                    .0
                    .event,
                Event::Accepted
            ));
        }
    }
    assert_eq!(outputs, 1);
    assert_eq!(worker.diagnostics.hardware_decoded, Some(false));
    assert_eq!(worker.diagnostics.inputs, 1);
    assert_eq!(worker.diagnostics.decoded, 1);
    assert_eq!(worker.diagnostics.outputs, 1);
    assert_eq!(worker.diagnostics.live_leases, 0);
    assert_eq!(worker.diagnostics.live_fds, 0);
    assert_eq!(worker.diagnostics.live_bytes, 0);
    assert_eq!(worker.diagnostics.export_failures, 0);
    assert!(!worker.diagnostics.waiting_for_keyframe);
}

#[test]
fn reset_and_stale_release_cannot_recycle_retained_frames() {
    let mut worker = Worker::launch();
    assert!(matches!(
        worker.configure("software", ""),
        Event::Configured { .. }
    ));
    let mut held = Vec::new();
    for index in 0..5 {
        assert!(matches!(
            worker.command(Operation::Reset, &[])[0].0.event,
            Event::Reset
        ));
        thread::sleep(Duration::from_millis(40));
        let (expected_id, responses) = worker.decode(index);
        let mut accounted = 0;
        for (response, fds) in responses {
            match response.event {
                Event::Output {
                    input_id, frame, ..
                } => {
                    assert!(index < 3, "reset bypassed the three retained-frame limit");
                    assert_eq!(input_id, expected_id);
                    held.push((frame, fds));
                    accounted += 1;
                }
                Event::Dropped { input_id } => {
                    assert!(index >= 3);
                    assert_eq!(input_id, expected_id);
                    accounted += 1;
                }
                _ => {}
            }
        }
        assert_eq!(
            accounted, 1,
            "every decoded input must be presented or explicitly dropped"
        );
        if index == 3 {
            worker.generation += 1;
            assert!(matches!(
                worker.command(
                    Operation::Release {
                        token: held[0].0.token
                    },
                    &[]
                )[0]
                .0
                .event,
                Event::Error { .. }
            ));
            worker.generation -= 1;
        }
    }
    let oldest = held[0].0.token;
    for _ in 0..2 {
        assert!(matches!(
            worker.command(Operation::Release { token: oldest }, &[])[0]
                .0
                .event,
            Event::Accepted
        ));
    }
    worker.command(Operation::Reset, &[]);
    thread::sleep(Duration::from_millis(40));
    let (_, recovered) = worker.decode(99);
    assert!(
        recovered
            .iter()
            .any(|(response, _)| matches!(&response.event,
        Event::Output { frame, .. } if frame.token > held[2].0.token))
    );
    for (frame, mut fds) in held {
        let Surface::CpuI420 { size } = frame.surface else {
            panic!("CPU fixture")
        };
        assert_eq!(
            transport::read_pixels(fds.remove(0), size)
                .expect("worker fixture setup or response failed")[0],
            81
        );
    }
}

#[test]
fn failed_hardware_initialization_allows_software_configuration() {
    let mut worker = Worker::launch();
    assert!(matches!(
        worker.configure("vaapi", "/nonexistent-tungstn-render-device"),
        Event::Error { .. }
    ));
    assert!(matches!(
        worker.configure("software", ""),
        Event::Configured { .. }
    ));
    assert!(worker.decode(42).1.iter().any(|(response, _)| matches!(
        response.event,
        Event::Output {
            hardware_decoded: false,
            ..
        }
    )));
}

#[test]
fn sdk_pixels_preserve_layout_color_and_ownership_without_a_frame_rate_ceiling() {
    let mut worker = Worker::launch();
    assert!(matches!(
        worker.command(Operation::ConfigureUpload { device: None }, &[])[0]
            .0
            .event,
        Event::Configured { .. }
    ));
    // Odd dimensions exercise every chroma row; crop and range survive the shared FFmpeg
    // preparation path. This test never opens a GPU or runs live-room qualification.
    let source = Frame {
        version: PRESENTATION_PROTOCOL_VERSION,
        nonce: [1; 16],
        generation: worker.generation,
        token: 1,
        track_id: "sdk-test".into(),
        width: 33,
        height: 31,
        visible: [2, 2, 29, 27],
        rotation: 0,
        color: Color {
            primaries: 1,
            transfer: 1,
            matrix: 1,
            full_range: Some(true),
        },
        source_pixel_format: DRM_I420,
        preparation: Preparation::CpuFrame,
        preparation_us: 0,
        webrtc_deadline_us: 0,
        webrtc_clock_us: 0,
        decode_monotonic_us: 0,
        decode_epoch_us: 0,
        surface: Surface::CpuI420 {
            size: i420_size(33, 31),
        },
    };
    let pixels = (0..i420_size(33, 31))
        .map(|index| (index % 251) as u8)
        .collect::<Vec<_>>();
    let fd = transport::sealed_pixels(&pixels).expect("immutable SDK pixels");
    let mut stale = source.clone();
    stale.generation += 1;
    assert!(matches!(
        worker.command(
            Operation::Upload {
                frame: Box::new(stale)
            },
            &[fd.as_fd()]
        )[0]
        .0
        .event,
        Event::Error { .. }
    ));
    for _ in 0..64 {
        let frames = worker.command(
            Operation::Upload {
                frame: Box::new(source.clone()),
            },
            &[fd.as_fd()],
        );
        let mut outputs = 0;
        for (response, mut fds) in frames {
            if let Event::Output {
                frame,
                hardware_decoded,
                input_id,
                ..
            } = response.event
            {
                outputs += 1;
                assert_eq!(input_id, response.request_id);
                assert!(!hardware_decoded);
                assert_eq!(frame.visible, source.visible);
                assert_eq!(frame.color, source.color);
                assert_eq!(frame.source_pixel_format, DRM_I420);
                assert_eq!(frame.preparation, Preparation::CpuFrame);
                assert_eq!(
                    transport::read_pixels(fds.remove(0), pixels.len() as u64)
                        .expect("returned pixels"),
                    pixels
                );
                assert_eq!(worker.diagnostics.live_leases, 1);
                worker.command(Operation::Release { token: frame.token }, &[]);
            }
        }
        assert_eq!(
            outputs, 1,
            "available capacity must not be throttled by a CPU timer"
        );
        assert_eq!(worker.diagnostics.live_leases, 0);
        assert_eq!(worker.diagnostics.live_bytes, 0);
    }
    assert_eq!(
        worker.diagnostics.decoded, 0,
        "SDK upload must not count as decode"
    );
    assert_eq!(worker.diagnostics.hardware_decoded, None);
    assert_eq!(worker.diagnostics.dropped, 0);
    assert!(!worker.diagnostics.waiting_for_keyframe);
}

#[test]
fn unauthenticated_peer_is_disconnected_without_waiting_for_more_input() {
    let mut worker = Worker::launch();
    transport::send(
        &worker.socket,
        &Request {
            version: decode::VERSION,
            nonce: [2; 16],
            generation: 7,
            request_id: 1,
            operation: Operation::Reset,
        },
        &[],
    )
    .expect("worker fixture setup or response failed");
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        if let Some(status) = worker
            .child
            .try_wait()
            .expect("worker fixture setup or response failed")
        {
            assert!(!status.success());
            break;
        }
        assert!(
            Instant::now() < deadline,
            "worker did not reject the wrong nonce promptly"
        );
        thread::sleep(Duration::from_millis(5));
    }
}
