#![cfg_attr(
    all(test, target_os = "macos"),
    allow(
        linker_messages,
        reason = "macOS compact-unwind metadata exceeds 16 MiB in the Matrix SDK test binary; linker falls back to DWARF __eh_frame unwinding"
    )
)]

use std::{path::PathBuf, time::Duration};

use tokio::time::timeout;
use tungstn_core::voip::video_worker::{
    VideoWorkerClient, VideoWorkerFailure, VideoWorkerLaunchConfig, VideoWorkerLifecycle,
};
use tungstn_media_worker_protocol::WorkerGeneration;

const HEARTBEAT_INTERVAL: Duration = Duration::from_millis(100);
const STARTUP_TIMEOUT: Duration = Duration::from_secs(5);
const STATE_TIMEOUT: Duration = Duration::from_secs(5);
const ENCODED_QUEUE_CAPACITY: usize = 3;

fn launch_config(generation: u64) -> VideoWorkerLaunchConfig {
    VideoWorkerLaunchConfig::new(
        PathBuf::from(env!("CARGO_BIN_EXE_tungstn-video-worker")),
        WorkerGeneration::new(generation).expect("test generation must be non-zero"),
        HEARTBEAT_INTERVAL,
        STARTUP_TIMEOUT,
        ENCODED_QUEUE_CAPACITY,
    )
    .expect("test worker configuration must be valid")
}

async fn wait_for_lifecycle(
    client: &VideoWorkerClient,
    lifecycle: VideoWorkerLifecycle,
) -> tungstn_core::voip::video_worker::VideoWorkerSnapshot {
    let mut snapshots = client.subscribe();
    timeout(STATE_TIMEOUT, async {
        loop {
            let snapshot = snapshots.borrow_and_update().clone();
            if snapshot.lifecycle() == lifecycle {
                return snapshot;
            }
            snapshots
                .changed()
                .await
                .expect("supervisor snapshot sender must remain available");
        }
    })
    .await
    .expect("worker lifecycle transition must complete")
}

#[tokio::test]
async fn supervisor_completes_structured_worker_shutdown() {
    let (client, _frames, _screen_audio_frames) = VideoWorkerClient::spawn(launch_config(41))
        .await
        .expect("supervisor should launch the worker");

    assert_eq!(client.snapshot().lifecycle(), VideoWorkerLifecycle::Idle);
    assert!(client.snapshot().process_id().is_some());

    client
        .shutdown()
        .await
        .expect("worker should complete structured shutdown");
    client
        .shutdown()
        .await
        .expect("repeated structured shutdown should be idempotent");
    assert_eq!(client.snapshot().lifecycle(), VideoWorkerLifecycle::Stopped);
    assert!(client.snapshot().process_id().is_none());
}

#[tokio::test]
async fn hard_worker_failure_stays_inside_video_supervision() {
    let (client, _frames, _screen_audio_frames) = VideoWorkerClient::spawn(launch_config(42))
        .await
        .expect("supervisor should launch the worker");
    let process_id = client
        .snapshot()
        .process_id()
        .expect("running worker should expose its process ID");

    let voice_sentinel = tokio::spawn(async {
        tokio::time::sleep(Duration::from_millis(250)).await;
        "voice-still-running"
    });
    #[cfg(unix)]
    let kill_status = tokio::process::Command::new("kill")
        .arg("-KILL")
        .arg(process_id.to_string())
        .status()
        .await
        .expect("test should invoke the platform kill command");
    #[cfg(windows)]
    let kill_status = tokio::process::Command::new("taskkill.exe")
        .args(["/F", "/PID", &process_id.to_string()])
        .creation_flags(0x0800_0000)
        .status()
        .await
        .expect("test should terminate only its owned video worker");
    assert!(kill_status.success());

    let failed = wait_for_lifecycle(&client, VideoWorkerLifecycle::Failed).await;
    assert_eq!(failed.failure(), Some(VideoWorkerFailure::PeerExited));
    assert_eq!(
        voice_sentinel
            .await
            .expect("voice sentinel must remain alive"),
        "voice-still-running"
    );

    let (replacement, _replacement_frames, _replacement_screen_audio_frames) =
        VideoWorkerClient::spawn(launch_config(43))
            .await
            .expect("room-side supervisor should launch a fresh worker generation");
    assert_eq!(replacement.generation().get(), 43);
    assert_eq!(
        replacement.snapshot().lifecycle(),
        VideoWorkerLifecycle::Idle
    );
    replacement
        .shutdown()
        .await
        .expect("replacement worker should complete structured shutdown");
}

#[cfg(target_os = "linux")]
#[tokio::test]
#[ignore = "requires a running PipeWire user session"]
async fn worker_process_owns_repeatable_screen_audio_discovery() {
    let (client, _frames, _screen_audio_frames) = VideoWorkerClient::spawn(launch_config(43))
        .await
        .expect("supervisor should launch the worker");

    for inventory_generation in 1..=3 {
        let inventory = client
            .discover_screen_audio(inventory_generation)
            .await
            .expect("isolated worker discovery should succeed");
        assert_eq!(inventory.generation(), inventory_generation);
    }

    client
        .shutdown()
        .await
        .expect("worker should complete structured shutdown");
}
