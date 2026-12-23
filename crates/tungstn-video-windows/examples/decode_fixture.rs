#[cfg(target_os = "windows")]
fn main() -> Result<(), Box<dyn std::error::Error>> {
    for frame in tungstn_video_windows::decoder::probe_decoder()? {
        println!(
            "hardware H264 input={} {}x{} adapter={} preparation_us={} native_handle={}",
            frame.input_id,
            frame.texture.resolution.width(),
            frame.texture.resolution.height(),
            frame.texture.adapter_luid,
            frame.preparation_us,
            frame.texture.handle() != 0
        );
    }
    Ok(())
}
#[cfg(not(target_os = "windows"))]
fn main() {}
