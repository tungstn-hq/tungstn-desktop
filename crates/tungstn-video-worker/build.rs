use std::{env, path::PathBuf};

fn main() {
    println!("cargo:rerun-if-env-changed=TUNGSTN_MACOS_FFMPEG_PREFIX");
    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("macos")
        || env::var_os("CARGO_FEATURE_FFMPEG_VIDEOTOOLBOX").is_none()
    {
        return;
    }
    println!("cargo:rustc-link-arg=-Wl,-rpath,@loader_path/native-video-ffmpeg/lib");
    println!("cargo:rustc-link-arg=-Wl,-rpath,@loader_path/../Frameworks/native-video-ffmpeg/lib");
    if env::var("PROFILE").as_deref() != Ok("release") {
        let prefix = env::var_os("TUNGSTN_MACOS_FFMPEG_PREFIX")
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").expect("manifest directory"))
                    .join("../../target/native-video-ffmpeg-macos")
            });
        println!(
            "cargo:rustc-link-arg=-Wl,-rpath,{}",
            prefix.join("lib").display()
        );
    }
}
