use std::{
    env, fs,
    path::{Path, PathBuf},
};

fn main() {
    println!("cargo:rustc-check-cfg=cfg(tungstn_windows_ffmpeg)");
    println!("cargo:rerun-if-changed=src/ffmpeg.c");
    println!("cargo:rerun-if-changed=src/ffmpeg.h");
    println!("cargo:rerun-if-changed=src/surfaces.c");
    println!("cargo:rerun-if-changed=src/surfaces.h");
    println!("cargo:rerun-if-changed=src/cuda_surfaces.c");
    println!("cargo:rerun-if-changed=src/cuda_surfaces.h");
    println!("cargo:rerun-if-changed=src/ffmpeg_windows.c");
    println!("cargo:rerun-if-changed=src/ffmpeg_windows.h");
    println!("cargo:rerun-if-env-changed=TUNGSTN_FFMPEG_PREFIX");
    println!("cargo:rerun-if-env-changed=TUNGSTN_WINDOWS_FFMPEG_PREFIX");

    match env::var("CARGO_CFG_TARGET_OS").as_deref() {
        Ok("linux") => build_linux(),
        Ok("windows") => build_windows(),
        _ => {}
    }
}

fn build_linux() {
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

fn build_windows() {
    let prefix = env::var_os("TUNGSTN_WINDOWS_FFMPEG_PREFIX")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").expect("manifest directory"))
                .join("../../target/native-video-ffmpeg-windows")
        });
    let manifest = prefix.join("build-manifest.json");
    let lib_dir = prefix.join("lib");
    let avcodec_lib = lib_dir.join("avcodec.lib");
    let avutil_lib = lib_dir.join("avutil.lib");

    // Watch the manifest and import libraries so Cargo rebuilds automatically once the
    // pinned Windows FFmpeg prefix is generated or updated.
    println!("cargo:rerun-if-changed={}", manifest.display());
    println!("cargo:rerun-if-changed={}", avcodec_lib.display());
    println!("cargo:rerun-if-changed={}", avutil_lib.display());

    if !manifest.is_file() || !avcodec_lib.is_file() || !avutil_lib.is_file() {
        return;
    }

    let dlls = read_manifest_dlls(&manifest, &prefix.join("bin"));
    assert!(
        !dlls.is_empty(),
        "Windows FFmpeg manifest or bin/ must declare at least one DLL for /DELAYLOAD"
    );

    println!("cargo:rustc-cfg=tungstn_windows_ffmpeg");
    println!(
        "cargo:rustc-env=TUNGSTN_WINDOWS_FFMPEG_DLLS={}",
        dlls.join(";")
    );

    let mut build = cc::Build::new();
    build
        .file("src/ffmpeg_windows.c")
        .include(prefix.join("include"))
        .warnings(true);
    if env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") {
        // Match Rust's `+crt-static` (/MT) configured in `.cargo/config.toml`.
        build.static_crt(true);
        build.flag_if_supported("/std:c17");
    } else {
        build.flag_if_supported("-std=c17");
    }
    build.compile("tungstn_decode_windows_ffi");

    println!("cargo:rustc-link-search=native={}", lib_dir.display());
    println!("cargo:rustc-link-lib=avcodec");
    println!("cargo:rustc-link-lib=avutil");
    println!("cargo:rustc-link-lib=delayimp");
    for dll in &dlls {
        println!("cargo:rustc-link-arg=/DELAYLOAD:{dll}");
    }
    // Suppress LNK4199 on test binaries (e.g. Linux-only integration tests or unit test harnesses)
    // that do not reference delay-loaded FFmpeg imports; Cargo denies linker warnings.
    if env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") {
        println!("cargo:rustc-link-arg=/IGNORE:4199");
    }
}

fn is_safe_dll_name(name: &str) -> bool {
    !name.is_empty()
        && !name.contains('/')
        && !name.contains('\\')
        && !name.contains('\0')
        && name.len() > 4
        && name[name.len() - 4..].eq_ignore_ascii_case(".dll")
}

fn read_manifest_dlls(manifest: &Path, bin_dir: &Path) -> Vec<String> {
    if let Ok(raw) = fs::read_to_string(manifest)
        && let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&raw)
        && let Some(entries) = parsed.get("dlls").and_then(serde_json::Value::as_array)
    {
        let dlls: Vec<String> = entries
            .iter()
            .filter_map(serde_json::Value::as_str)
            .filter(|name| is_safe_dll_name(name))
            .map(ToOwned::to_owned)
            .collect();
        if !dlls.is_empty() {
            return dlls;
        }
    }

    let mut fallback = Vec::new();
    if let Ok(entries) = fs::read_dir(bin_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_file()
                && let Some(name) = path.file_name().and_then(|n| n.to_str())
                && is_safe_dll_name(name)
            {
                fallback.push(name.to_owned());
            }
        }
    }
    fallback.sort();
    fallback
}
