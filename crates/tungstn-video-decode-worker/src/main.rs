#[cfg(target_os = "linux")]
mod ffi;
#[cfg(target_os = "linux")]
mod worker;

#[cfg(target_os = "linux")]
fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args = std::env::args().skip(1).collect::<Vec<_>>();
    match args.as_slice() {
        [build] if build == "--build-info" => println!("{}", ffi::build_info()),
        [probe] if probe == "--probe" => {
            let mut results = Vec::new();
            let mut devices = std::fs::read_dir("/dev/dri").into_iter().flatten().flatten()
                .map(|entry| entry.path()).filter(|path| path.file_name().is_some_and(|name| name.to_string_lossy().starts_with("renderD")))
                .collect::<Vec<_>>();
            devices.sort();
            for codec in ["h264", "av1", "hevc", "vp8", "vp9"] {
                for device in &devices {
                    let result = ffi::Decoder::new(codec, "vaapi", &device.to_string_lossy());
                    results.push(serde_json::json!({"codec":codec,"backend":"vaapi","device":device,
                        "initialized":result.is_ok(),"error":result.err(), "decode_qualified":false}));
                }
                for backend in ["cuda", "software"] {
                    let result = ffi::Decoder::new(codec, backend, "");
                    results.push(serde_json::json!({"codec":codec,"backend":backend,"initialized":result.is_ok(),"error":result.err(),"decode_qualified":false}));
                }
            }
            println!("{}", serde_json::json!({"build":ffi::build_info(),"probes":results}));
        }
        [fixture, codec, backend, device, path] if fixture == "--fixture" => {
            // A fixture is a single complete elementary access unit. Production receives
            // assembled/decrypted access units from the SDK, not demuxed media files.
            let data = std::fs::read(path)?;
            let mut decoder = ffi::Decoder::new(codec, backend, device)?;
            let result = decoder.send(Some(&data), 1);
            if result < 0 { return Err(ffi::error_string(result).into()); }
            let mut frames = Vec::new();
            drain_fixture(&mut decoder, &mut frames)?;
            let result = decoder.send(None, 0);
            if result < 0 && result != ffi::EOF { return Err(ffi::error_string(result).into()); }
            drain_fixture(&mut decoder, &mut frames)?;
            if frames.is_empty() { return Err("fixture produced no frame".into()); }
            println!("{}", serde_json::json!({"build":ffi::build_info(),"frames":frames}));
        }
        [socket, path] if socket == "--socket" => {
            worker::run(std::path::Path::new(path), read_nonce()?)?;
        }
        _ => return Err("usage: tungstn-video-decode-worker --probe | --fixture CODEC BACKEND DEVICE ACCESS_UNIT | --socket PATH".into()),
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn drain_fixture(
    decoder: &mut ffi::Decoder,
    frames: &mut Vec<serde_json::Value>,
) -> Result<(), String> {
    loop {
        let mut frame = match decoder.receive() {
            Ok(frame) => frame,
            Err(ffi::AGAIN | ffi::EOF) => break,
            Err(error) => return Err(ffi::error_string(error)),
        };
        let exported = frame.export().ok();
        let pixels = frame.pixels().map_err(|error| error.to_string())?;
        frames.push(
            serde_json::json!({"width":frame.info.width,"height":frame.info.height,
            "input_id":frame.info.input_id,"hardware_decoded":frame.info.hardware != 0,
            "drm_prime_exported":exported.is_some(),"cpu_bytes":pixels.len()}),
        );
    }
    Ok(())
}

#[cfg(target_os = "windows")]
mod windows;
#[cfg(target_os = "windows")]
fn main() -> Result<(), Box<dyn std::error::Error>> {
    windows::main()
}

#[cfg(not(any(target_os = "linux", target_os = "windows")))]
fn main() {
    eprintln!("The native FFmpeg decode worker is supported on Linux only.");
}

#[cfg(any(target_os = "linux", target_os = "windows"))]
fn read_nonce() -> std::io::Result<[u8; 16]> {
    let mut nonce = [0; 16];
    std::io::Read::read_exact(&mut std::io::stdin().lock(), &mut nonce)?;
    Ok(nonce)
}
