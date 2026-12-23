use std::{path::Path, process::Stdio, time::Duration};

use futures_util::{SinkExt, StreamExt};
use tokio::process::Command;
use tokio_util::codec::{FramedRead, FramedWrite};
use tungstn_media_worker_protocol::{
    RoomCommand, RoomCommandEnvelope, RoomWorkerCodec, WorkerEvent, WorkerGeneration,
};

#[tokio::test]
async fn separate_binary_keeps_protocol_on_stdio_and_exits_structurally() {
    tokio::time::timeout(
        Duration::from_secs(30),
        check_protocol(Path::new(env!("CARGO_BIN_EXE_tungstn-video-worker")), false),
    )
    .await
    .expect("worker protocol should finish within the deadline");
}

#[cfg(target_os = "macos")]
#[tokio::test]
#[ignore = "build the signed development bundle with desktop/scripts/macos-sidecar-bundle.mjs first; probes synthetic encoder output only"]
async fn signed_macos_bundle_negotiates_and_probes_without_screen_capture() {
    let binary = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../target/debug/Tungstn Node Dev.app/Contents/MacOS/tungstn-video-worker");
    tokio::time::timeout(Duration::from_secs(30), check_protocol(&binary, true))
        .await
        .expect("bundled worker should finish within the deadline");
}

async fn check_protocol(binary: &Path, probe: bool) {
    let mut child = Command::new(binary)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .expect("video worker binary should spawn");
    let stdin = child.stdin.take().expect("worker stdin should be piped");
    let stdout = child.stdout.take().expect("worker stdout should be piped");
    let mut commands = FramedWrite::new(stdin, RoomWorkerCodec);
    let mut events = FramedRead::new(stdout, RoomWorkerCodec);
    let generation = WorkerGeneration::new(17).expect("non-zero generation");

    commands
        .send(RoomCommandEnvelope::new(
            generation,
            RoomCommand::hello(10_000).expect("valid heartbeat"),
        ))
        .await
        .expect("hello should send");
    let ready = events
        .next()
        .await
        .expect("worker should emit ready")
        .expect("ready should be valid binary protocol");
    assert!(matches!(ready.event(), WorkerEvent::Ready { .. }));

    if probe {
        commands
            .send(RoomCommandEnvelope::new(
                generation,
                RoomCommand::ProbeMediaCapabilities {
                    probe_generation: 23,
                },
            ))
            .await
            .expect("capability request should send");
        let report = events
            .next()
            .await
            .expect("worker should emit capabilities")
            .expect("capabilities should decode");
        let WorkerEvent::MediaCapabilities {
            probe_generation,
            capabilities,
        } = report.event()
        else {
            panic!("expected a capability report");
        };
        assert_eq!(*probe_generation, 23);
        assert_eq!(
            capabilities.backend(),
            tungstn_media_worker_protocol::WorkerScreenCaptureBackend::MacScreenCaptureKit
        );
        assert!(!capabilities.hardware_zero_copy_eligible());
        assert!(capabilities.publishable_software_codecs().is_empty());
        assert!(
            !capabilities
                .publishable_hardware_codecs()
                .contains(tungstn_media::VideoCodec::Av1)
        );
        eprintln!("Bundled worker capabilities: {capabilities:?}");
    }

    commands
        .send(RoomCommandEnvelope::new(
            generation,
            RoomCommand::Ping { nonce: 123 },
        ))
        .await
        .expect("ping should send");
    let pong = events
        .next()
        .await
        .expect("worker should emit pong")
        .expect("pong should decode");
    assert!(matches!(pong.event(), WorkerEvent::Pong { nonce: 123 }));

    commands
        .send(RoomCommandEnvelope::new(generation, RoomCommand::Shutdown))
        .await
        .expect("shutdown should send");
    let stopped = events
        .next()
        .await
        .expect("worker should emit stopped")
        .expect("stopped should decode");
    assert!(matches!(stopped.event(), WorkerEvent::Stopped));
    let status = child.wait().await.expect("worker should be waitable");
    assert!(status.success());
}
