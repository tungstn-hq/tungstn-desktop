use std::{env, path::PathBuf};

fn main() {
    println!("cargo:rerun-if-changed=src/ffmpeg.c");
    println!("cargo:rerun-if-changed=src/ffmpeg.h");
    println!("cargo:rerun-if-changed=src/surfaces.c");
    println!("cargo:rerun-if-changed=src/surfaces.h");
    println!("cargo:rerun-if-changed=src/cuda_surfaces.c");
    println!("cargo:rerun-if-changed=src/cuda_surfaces.h");
    println!("cargo:rerun-if-env-changed=TUNGSTN_FFMPEG_PREFIX");
    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("linux") {
        return;
    }
    let prefix = env::var_os("TUNGSTN_FFMPEG_PREFIX")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").expect("manifest directory"))
                .join("../../target/native-video-ffmpeg")
        });
    assert!(
        prefix.join("build-manifest.json").is_file()
            && prefix.join("include/tungstn_ffmpeg_contract.h").is_file(),
        "Build the pinned decoder libraries first: python3 desktop/scripts/build-linux-ffmpeg.py"
    );
    println!(
        "cargo:rerun-if-changed={}",
        prefix.join("build-manifest.json").display()
    );
    cc::Build::new()
        .file("src/ffmpeg.c")
        .file("src/surfaces.c")
        .file("src/cuda_surfaces.c")
        .include(prefix.join("include"))
        .flag_if_supported("-std=c17")
        .warnings(true)
        .compile("tungstn_decode_ffi");
    println!(
        "cargo:rustc-link-search=native={}",
        prefix.join("lib").display()
    );
    for library in ["avcodec", "avutil", "swscale", "va"] {
        println!("cargo:rustc-link-lib=dylib={library}");
    }
    // A private library directory travels beside the decoder binary. The absolute path is
    // only for local debug builds; release packages use the origin-relative directory.
    println!("cargo:rustc-link-arg=-Wl,-rpath,$ORIGIN/native-video-ffmpeg/lib");
    if env::var("PROFILE").as_deref() != Ok("release") {
        println!(
            "cargo:rustc-link-arg=-Wl,-rpath,{}",
            prefix.join("lib").display()
        );
    }
}
