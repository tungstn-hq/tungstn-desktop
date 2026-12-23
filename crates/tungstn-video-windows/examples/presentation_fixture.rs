#[cfg(windows)]
fn run() -> Result<(), Box<dyn std::error::Error>> {
    use std::{
        thread,
        time::{Duration, Instant},
    };
    use tungstn_media::VideoResolution;
    use tungstn_media_presentation_protocol::{
        PRESENTATION_PROTOCOL_VERSION,
        windows::{Color, DXGI_BGRA8, Frame, Release, SharedTexture, parse_nonce},
        windows_transport::{Connection, monotonic_us},
    };
    use tungstn_video_windows::presentation::PresentationDevice;
    let nonce = parse_nonce(&std::env::var("TUNGSTN_PRESENTATION_NONCE")?)?;
    let connection = Connection::connect(
        &std::env::var("TUNGSTN_PRESENTATION_PIPE")?,
        std::env::var("TUNGSTN_PRESENTATION_PID")?.parse()?,
    )?;
    let device = PresentationDevice::new()?;
    for (index, color) in [
        [1.0, 0.0, 0.0, 1.0],
        [0.0, 1.0, 0.0, 1.0],
        [0.0, 0.0, 1.0, 1.0],
    ]
    .into_iter()
    .enumerate()
    {
        let texture = device.checkerboard(VideoResolution::new(64, 64)?, color, index as u32)?;
        let frame = Frame {
            version: PRESENTATION_PROTOCOL_VERSION,
            nonce,
            generation: 42,
            token: index as u64 + 1,
            track_id: "windows-gpu-fixture".into(),
            width: 64,
            height: 64,
            rotation: 0,
            color: Color {
                primaries: 1,
                transfer: 13,
                matrix: 0,
                full_range: Some(true),
            },
            preparation_us: 0,
            cpu_readback: false,
            webrtc_deadline_us: 0,
            webrtc_clock_us: 0,
            decode_monotonic_us: monotonic_us(),
            decode_epoch_us: 0,
            mapping_handle: 0,
            size: 64 * 64 * 4,
            texture: Some(SharedTexture {
                nt_handle: texture.handle(),
                dxgi_format: DXGI_BGRA8,
                source_format: DXGI_BGRA8,
                adapter_luid: texture.adapter_luid.clone(),
                subresource: 0,
                cpu_upload: false,
            }),
        };
        connection.send(&frame)?;
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            match connection.receive::<Release>() {
                Ok(release) => {
                    if !release.valid(&nonce)
                        || release.generation != 42
                        || release.token != frame.token
                        || release.import_failed
                    {
                        return Err("invalid GPU fixture release".into());
                    }
                    break;
                }
                Err(error)
                    if error.kind() == std::io::ErrorKind::WouldBlock
                        && Instant::now() < deadline =>
                {
                    thread::sleep(Duration::from_millis(1))
                }
                Err(error) => return Err(error.into()),
            }
        }
        // Never overwrite/reuse or close the exported allocation before the GPU acknowledgment.
        drop(texture);
    }
    Ok(())
}
fn main() -> Result<(), Box<dyn std::error::Error>> {
    #[cfg(windows)]
    run()?;
    Ok(())
}
