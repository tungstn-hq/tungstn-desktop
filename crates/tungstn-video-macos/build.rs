use std::{env, path::PathBuf};

fn main() {
    println!("cargo:rerun-if-env-changed=TUNGSTN_MACOS_FFMPEG_PREFIX");
    println!("cargo:rerun-if-changed=src/ffmpeg/bridge.c");
    println!("cargo:rerun-if-changed=src/ffmpeg/bridge.h");
    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("macos")
        || env::var_os("CARGO_FEATURE_FFMPEG_VIDEOTOOLBOX").is_none()
    {
        return;
    }
    let prefix = env::var_os("TUNGSTN_MACOS_FFMPEG_PREFIX")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").expect("manifest directory"))
                .join("../../target/native-video-ffmpeg-macos")
        });
    assert!(
        prefix.join("build-manifest.json").is_file(),
        "Build the pinned encoder libraries: python3 desktop/scripts/build-macos-ffmpeg.py"
    );
    println!(
        "cargo:rerun-if-changed={}",
        prefix.join("build-manifest.json").display()
    );
    cc::Build::new()
        .file("src/ffmpeg/bridge.c")
        .include(prefix.join("include"))
        .flag("-std=c17")
        .flag("-mmacosx-version-min=12.3")
        .warnings(true)
        .warnings_into_errors(true)
        .compile("tungstn_ffmpeg_videotoolbox");
    println!(
        "cargo:rustc-link-search=native={}",
        prefix.join("lib").display()
    );
    for library in ["avcodec", "avutil"] {
        println!("cargo:rustc-link-lib=dylib={library}");
    }
    // This package's test executable also needs the private libraries. The
    // worker supplies its own relocatable runpaths in its build script.
    println!(
        "cargo:rustc-link-arg=-Wl,-rpath,{}",
        prefix.join("lib").display()
    );
}
