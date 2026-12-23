//! Synthetic binary ingress proof. No screen capture, media session or credentials.
#[cfg(target_os = "windows")]
fn main() -> Result<(), Box<dyn std::error::Error>> {
    use std::{
        env, io, thread,
        time::{Duration, Instant},
    };
    use tungstn_media_presentation_protocol::{
        PRESENTATION_PROTOCOL_VERSION,
        windows::{Color, Frame, Release, parse_nonce},
        windows_transport::{Connection, Pixels, monotonic_us},
    };
    let nonce = parse_nonce(&env::var("TUNGSTN_PRESENTATION_NONCE")?)?;
    let pipe = Connection::connect(
        &env::var("TUNGSTN_PRESENTATION_PIPE")?,
        env::var("TUNGSTN_PRESENTATION_PID")?.parse()?,
    )?;
    let pixels = Pixels::new(&[16, 32, 64, 128, 128, 128])?;
    for token in 1..=3 {
        pipe.send(&Frame {
            version: PRESENTATION_PROTOCOL_VERSION,
            nonce,
            generation: 42,
            token,
            track_id: "windows-fixture".into(),
            width: 2,
            height: 2,
            rotation: 0,
            color: Color::default(),
            preparation_us: 0,
            cpu_readback: false,
            webrtc_deadline_us: 101_000,
            webrtc_clock_us: 1_000,
            decode_monotonic_us: monotonic_us(),
            decode_epoch_us: 0,
            mapping_handle: pixels.handle(),
            texture: None,
            size: 6,
        })?;
    }
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut releases = std::collections::HashSet::new();
    while releases.len() < 3 {
        match pipe.receive::<Release>() {
            Ok(release) => {
                assert!(release.valid(&nonce));
                assert_eq!(release.generation, 42);
                assert!((1..=3).contains(&release.token));
                assert!(releases.insert(release.token), "duplicate release");
            }
            Err(error)
                if error.kind() == io::ErrorKind::WouldBlock && Instant::now() < deadline =>
            {
                thread::sleep(Duration::from_millis(2))
            }
            Err(error) => return Err(error.into()),
        }
    }
    Ok(())
}

#[cfg(not(target_os = "windows"))]
fn main() {}
