fn main() {
    #[cfg(target_os = "windows")]
    println!("{:#?}", tungstn_video_windows::probe_encoder_capabilities());
}
