#[cfg(target_os = "windows")]
fn main() -> Result<(), Box<dyn std::error::Error>> {
    use tungstn_media::{VideoCodec, VideoResolution};
    let codec = if std::env::args().any(|arg| arg == "--av1") {
        VideoCodec::Av1
    } else {
        VideoCodec::H264
    };
    let resolution = if std::env::args().any(|arg| arg == "--4k") {
        VideoResolution::new(3840, 2160)?
    } else {
        VideoResolution::new(1920, 1080)?
    };
    println!(
        "{}",
        serde_json::to_string_pretty(&tungstn_video_windows::qualification::probe_rate(
            codec,
            resolution,
            std::env::args().any(|arg| arg == "--pixel-noise"),
            std::env::args().any(|arg| arg == "--change-fps")
        )?)?
    );
    Ok(())
}
#[cfg(not(target_os = "windows"))]
fn main() {}
