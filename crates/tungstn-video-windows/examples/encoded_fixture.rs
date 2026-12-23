//! Synthetic access units for the explicit Electron codec round-trip check.
//! This fixture uses JSON bytes only for small test samples; production uses binary IPC.
#[cfg(target_os = "windows")]
fn main() -> Result<(), Box<dyn std::error::Error>> {
    use tungstn_media::{EncodedFrameType, VideoCodec};
    let codec = if std::env::args().any(|arg| arg == "--av1") {
        VideoCodec::Av1
    } else {
        VideoCodec::H264
    };
    let units = tungstn_video_windows::probe_codec_access_units(codec)?;
    let units: Vec<_> = units
        .iter()
        .map(|unit| {
            serde_json::json!({
                "data": unit.payload(), "timestamp": unit.timestamp().as_micros(),
                "type": if unit.frame_type() == EncodedFrameType::Key { "key" } else { "delta" },
                "width": unit.resolution().width(), "height": unit.resolution().height(),
            })
        })
        .collect();
    println!(
        "{}",
        serde_json::json!({ "codec": if codec == VideoCodec::Av1 { "av1" } else { "h264" }, "units": units })
    );
    Ok(())
}
#[cfg(not(target_os = "windows"))]
fn main() {}
