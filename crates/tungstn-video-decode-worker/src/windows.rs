//! Isolated Windows hardware video decoder worker.
//!
//! Prefers FFmpeg D3D11VA (`av1` / `h264` / `hevc` / `vp9`) bound to our selected hardware
//! D3D11 adapter (with Tier 0 same-adapter zero-copy or Tier 1B Optimus cross-adapter NV12
//! bridge), and falls back cleanly to the system H.264 Media Foundation MFT (`mf-d3d11`) when
//! FFmpeg D3D11VA is unavailable.
//!
//! Owns decoder-reference surfaces separately from immutable `SharedBgra` presentation
//! allocations, retained until authenticated release.

use std::{
    collections::HashMap,
    io,
    time::{Duration, Instant},
};
use tungstn_media_presentation_protocol::{
    PRESENTATION_PROTOCOL_VERSION,
    decode::MAX_PENDING_INPUTS,
    windows::{Color, DXGI_BGRA8, DXGI_NV12, Frame, SharedTexture},
    windows_decode::{self as protocol, Event, Operation, Request, Response},
    windows_transport::{Connection, monotonic_us, wait_many},
};
#[cfg(tungstn_windows_ffmpeg)]
use tungstn_video_windows::decoder::{ExportedFrame, WindowsD3D11DecodeContext};
use tungstn_video_windows::{
    decoder::{WindowsDecoder, probe_d3d11va_inventory},
    presentation::SharedBgra,
};

const MAX_ACTIVE_LEASES: usize = 3;

mod dll_search {
    #![allow(
        unsafe_code,
        reason = "audited Win32 DLL search-path hardening via kernel32 SetDefaultDllDirectories/AddDllDirectory"
    )]

    use std::{
        ffi::c_void,
        os::windows::ffi::OsStrExt,
        path::{Path, PathBuf},
    };

    const LOAD_LIBRARY_SEARCH_APPLICATION_DIR: u32 = 0x0000_0200;
    const LOAD_LIBRARY_SEARCH_USER_DIRS: u32 = 0x0000_0400;
    const LOAD_LIBRARY_SEARCH_SYSTEM32: u32 = 0x0000_0800;

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn SetDefaultDllDirectories(directory_flags: u32) -> i32;
        fn AddDllDirectory(new_directory: *const u16) -> *mut c_void;
    }

    pub(super) struct DllSearchState {
        pub ffmpeg_dir: Option<PathBuf>,
        pub ffmpeg_ready: bool,
    }

    pub(super) fn normalize_dll_directory(dir: &Path) -> PathBuf {
        let resolved = std::fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
        strip_verbatim_prefix(&resolved)
    }

    pub(super) fn strip_verbatim_prefix(path: &Path) -> PathBuf {
        let Some(raw) = path.to_str() else {
            return path.to_path_buf();
        };
        if let Some(stripped) = raw.strip_prefix(r"\\?\")
            && !stripped.starts_with("UNC\\")
        {
            return PathBuf::from(stripped);
        }
        path.to_path_buf()
    }

    pub(super) fn candidate_ffmpeg_dirs(exe_dir: &Path) -> Vec<PathBuf> {
        let mut dirs = vec![exe_dir.join("native-video-ffmpeg").join("bin")];
        if cfg!(debug_assertions) {
            // `target/debug/tungstn-video-decode-worker.exe` -> `target/native-video-ffmpeg-windows/bin`
            if let Some(parent) = exe_dir.parent() {
                dirs.push(parent.join("native-video-ffmpeg-windows").join("bin"));
                // `target/debug/deps/<test>.exe` -> `target/native-video-ffmpeg-windows/bin`
                if let Some(grandparent) = parent.parent() {
                    dirs.push(grandparent.join("native-video-ffmpeg-windows").join("bin"));
                }
            }
            // Cargo 1.100+ build-dir layout:
            // `target/debug/build/<pkg>/<hash>/out/<test>.exe` -> `target/native-video-ffmpeg-windows/bin`
            if exe_dir.file_name().is_some_and(|name| name == "out")
                && let Some(build_dir) = exe_dir
                    .parent()
                    .and_then(Path::parent)
                    .and_then(Path::parent)
                && build_dir.file_name().is_some_and(|name| name == "build")
                && let Some(target_dir) = build_dir.parent().and_then(Path::parent)
            {
                let candidate = target_dir.join("native-video-ffmpeg-windows").join("bin");
                if !dirs.contains(&candidate) {
                    dirs.push(candidate);
                }
            }
        }
        dirs
    }

    fn dir_has_expected_ffmpeg_dlls(dir: &Path) -> bool {
        if !dir.is_dir() {
            return false;
        }
        #[cfg(tungstn_windows_ffmpeg)]
        {
            env!("TUNGSTN_WINDOWS_FFMPEG_DLLS")
                .split(';')
                .filter(|name| !name.is_empty())
                .all(|dll| dir.join(dll).is_file())
        }
        #[cfg(not(tungstn_windows_ffmpeg))]
        {
            let Ok(entries) = std::fs::read_dir(dir) else {
                return false;
            };
            let (mut has_avcodec, mut has_avutil) = (false, false);
            for entry in entries.flatten() {
                if let Some(name) = entry.file_name().to_str() {
                    let lower = name.to_ascii_lowercase();
                    if lower.starts_with("avcodec-") && lower.ends_with(".dll") {
                        has_avcodec = true;
                    } else if lower.starts_with("avutil-") && lower.ends_with(".dll") {
                        has_avutil = true;
                    }
                }
            }
            has_avcodec && has_avutil
        }
    }

    /// Hardens process DLL search order (application dir + explicit user dir + System32 only,
    /// excluding CWD and `PATH`) and registers the private FFmpeg bin directory for `/DELAYLOAD`.
    pub(super) fn configure() -> DllSearchState {
        // SAFETY: standard kernel32 process-wide DLL directory policy flags.
        let policy_ok = unsafe {
            SetDefaultDllDirectories(
                LOAD_LIBRARY_SEARCH_APPLICATION_DIR
                    | LOAD_LIBRARY_SEARCH_USER_DIRS
                    | LOAD_LIBRARY_SEARCH_SYSTEM32,
            ) != 0
        };
        let exe_dir = std::env::current_exe()
            .ok()
            .and_then(|path| path.parent().map(Path::to_path_buf));
        let Some(exe_dir) = exe_dir else {
            return DllSearchState {
                ffmpeg_dir: None,
                ffmpeg_ready: false,
            };
        };
        let Some(dir) = candidate_ffmpeg_dirs(&exe_dir)
            .into_iter()
            .find(|candidate| dir_has_expected_ffmpeg_dlls(candidate))
        else {
            return DllSearchState {
                ffmpeg_dir: None,
                ffmpeg_ready: false,
            };
        };
        let normalized = normalize_dll_directory(&dir);
        let wide: Vec<u16> = normalized
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        // SAFETY: `wide` is a valid NUL-terminated UTF-16 absolute directory path.
        let cookie = unsafe { AddDllDirectory(wide.as_ptr()) };
        let registered = policy_ok && !cookie.is_null();
        DllSearchState {
            ffmpeg_dir: Some(normalized),
            ffmpeg_ready: cfg!(tungstn_windows_ffmpeg) && registered,
        }
    }
}

#[cfg(tungstn_windows_ffmpeg)]
mod ffmpeg {
    #![allow(
        unsafe_code,
        reason = "audited worker-confined FFI boundary for delay-loaded FFmpeg D3D11VA C wrapper"
    )]

    use std::{
        ffi::{CStr, CString, c_char, c_int, c_void},
        ptr::NonNull,
    };
    use tungstn_video_windows::{
        WindowsVideoError,
        decoder::{ExportedFrame, WindowsD3D11DecodeContext},
        presentation::SharedBgra,
    };

    #[repr(C)]
    #[derive(Default)]
    pub(super) struct FrameInfo {
        pub input_id: i64,
        pub width: u32,
        pub height: u32,
        pub visible_x: u32,
        pub visible_y: u32,
        pub visible_width: u32,
        pub visible_height: u32,
        pub texture: *mut c_void,
        pub slice: u32,
        pub sw_format: u32,
        pub primaries: u32,
        pub transfer: u32,
        pub matrix: u32,
        pub full_range: u32,
    }

    unsafe extern "C" {
        fn tn_win_decoder_new(
            codec_name: *const c_char,
            d3d11_device: *mut c_void,
            error: *mut c_int,
        ) -> *mut c_void;
        fn tn_win_decoder_free(d: *mut c_void);
        fn tn_win_decoder_send(
            d: *mut c_void,
            data: *const u8,
            size: usize,
            input_id: i64,
        ) -> c_int;
        fn tn_win_decoder_receive(
            d: *mut c_void,
            out_frame: *mut *mut c_void,
            info: *mut FrameInfo,
        ) -> c_int;
        fn tn_win_frame_free(frame: *mut c_void);
        fn tn_win_version() -> *const c_char;
        fn tn_win_configuration() -> *const c_char;
        fn tn_win_license() -> *const c_char;
        fn tn_win_error(code: c_int, buf: *mut c_char, size: usize);
        fn tn_win_err_again() -> c_int;
        fn tn_win_err_eof() -> c_int;
    }

    pub(super) struct FfD3d11Decoder(NonNull<c_void>);

    impl FfD3d11Decoder {
        pub(super) fn new(
            codec: &str,
            context: &WindowsD3D11DecodeContext,
        ) -> Result<Self, String> {
            let codec_c = CString::new(codec).map_err(|error| error.to_string())?;
            let device = context.decode_device_raw();
            let mut error: c_int = 0;
            // SAFETY: `codec_c` is NUL-terminated; `device` is a live `ID3D11Device*` owned by
            // `context` which FFmpeg AddRefs into `AVD3D11VADeviceContext`.
            let ptr = unsafe { tn_win_decoder_new(codec_c.as_ptr(), device, &mut error) };
            NonNull::new(ptr)
                .map(Self)
                .ok_or_else(|| error_string(error))
        }

        pub(super) fn send(&mut self, data: Option<&[u8]>, input_id: i64) -> i32 {
            // SAFETY: `self.0` is a live owned decoder; `tn_win_decoder_send` copies the slice.
            unsafe {
                tn_win_decoder_send(
                    self.0.as_ptr(),
                    data.map_or(std::ptr::null(), <[u8]>::as_ptr),
                    data.map_or(0, <[u8]>::len),
                    input_id,
                )
            }
        }

        pub(super) fn receive(&mut self) -> Result<FfFrame, i32> {
            let mut frame_ptr = std::ptr::null_mut();
            let mut info = FrameInfo::default();
            // SAFETY: `self.0` is uniquely borrowed; out pointers are valid and initialized on success.
            let rc = unsafe { tn_win_decoder_receive(self.0.as_ptr(), &mut frame_ptr, &mut info) };
            if rc < 0 {
                return Err(rc);
            }
            let pointer = NonNull::new(frame_ptr).ok_or(-12)?;
            Ok(FfFrame { pointer, info })
        }
    }

    impl Drop for FfD3d11Decoder {
        fn drop(&mut self) {
            // SAFETY: `self.0` is uniquely owned by this wrapper and never shared across threads.
            unsafe {
                tn_win_decoder_free(self.0.as_ptr());
            }
        }
    }

    pub(super) struct FfFrame {
        pointer: NonNull<c_void>,
        pub info: FrameInfo,
    }

    impl FfFrame {
        /// Exports this D3D11VA NV12 surface onto `context`'s presentation adapter while keeping
        /// the underlying FFmpeg `AVFrame` (and its D3D11 texture slice) alive across the copy.
        pub(super) fn export_surface(
            &self,
            context: &mut WindowsD3D11DecodeContext,
        ) -> Result<(SharedBgra, bool), WindowsVideoError> {
            // SAFETY: `self` owns the live `AVFrame` whose `data[0]` is a valid `ID3D11Texture2D*`
            // on `context.decode_device_raw()` for the full duration of this synchronous export.
            unsafe {
                context.export_nv12_surface(
                    self.info.texture,
                    self.info.slice,
                    self.info.visible_width,
                    self.info.visible_height,
                    self.info.matrix,
                    self.info.full_range != 0,
                )
            }
        }

        /// 3-stage pipelined Tier 1B / synchronous Tier 0 export. When the returned bool is
        /// `true`, the caller MUST keep `self` alive until the next staged export, `poll_staged`,
        /// or `wait_idle` retires `decode_gpu`'s copy from `self`'s texture slice.
        pub(super) fn export_surface_staged(
            &self,
            context: &mut WindowsD3D11DecodeContext,
            input_id: u64,
            rtp_timestamp: u32,
            started: std::time::Instant,
        ) -> Result<(Vec<ExportedFrame>, bool), WindowsVideoError> {
            // SAFETY: caller keeps `self` alive in `D3d11vaSession::pending_decode_frame` whenever
            // `retain_decode_surface` returns `true`, and calls `context.wait_idle()` before drop.
            unsafe {
                context.export_nv12_surface_staged(
                    self.info.texture,
                    self.info.slice,
                    self.info.visible_width,
                    self.info.visible_height,
                    self.info.matrix,
                    self.info.full_range != 0,
                    input_id,
                    rtp_timestamp,
                    started,
                )
            }
        }
    }

    impl Drop for FfFrame {
        fn drop(&mut self) {
            // SAFETY: `self.pointer` is uniquely owned and freed once via `av_frame_free`.
            unsafe {
                tn_win_frame_free(self.pointer.as_ptr());
            }
        }
    }

    pub(super) fn is_again(code: i32) -> bool {
        // SAFETY: pure constant getter returning `AVERROR(EAGAIN)`.
        code == unsafe { tn_win_err_again() }
    }

    pub(super) fn is_eof(code: i32) -> bool {
        // SAFETY: pure constant getter returning `AVERROR_EOF`.
        code == unsafe { tn_win_err_eof() }
    }

    pub(super) fn error_string(code: i32) -> String {
        let mut buf = [0_i8; 160];
        // SAFETY: `tn_win_error` writes at most `buf.len()` bytes and always NUL-terminates.
        unsafe {
            tn_win_error(code, buf.as_mut_ptr(), buf.len());
            CStr::from_ptr(buf.as_ptr()).to_string_lossy().into_owned()
        }
    }

    pub(super) fn build_info() -> serde_json::Value {
        // SAFETY: FFmpeg returns static NUL-terminated strings valid for the process lifetime.
        unsafe {
            serde_json::json!({
                "version": CStr::from_ptr(tn_win_version()).to_string_lossy(),
                "configuration": CStr::from_ptr(tn_win_configuration()).to_string_lossy(),
                "license": CStr::from_ptr(tn_win_license()).to_string_lossy(),
            })
        }
    }
}

#[cfg(tungstn_windows_ffmpeg)]
struct D3d11vaSession {
    // Drop order (after `Drop::drop` waits for all GPU fences to retire):
    // 1. `pending_decode_frame` (returns AVFrame DPB ref while FFmpeg codec + D3D11 device live)
    // 2. `ffmpeg` (releases FFmpeg AVCodecContext + AddRef'd ID3D11Device)
    // 3. `context` (releases D3D11 textures, video processors, and devices)
    pending_decode_frame: Option<ffmpeg::FfFrame>,
    ffmpeg: ffmpeg::FfD3d11Decoder,
    context: WindowsD3D11DecodeContext,
}

#[cfg(tungstn_windows_ffmpeg)]
impl Drop for D3d11vaSession {
    fn drop(&mut self) {
        self.context.wait_idle();
        self.pending_decode_frame = None;
    }
}

enum ActiveDecoder {
    #[cfg(tungstn_windows_ffmpeg)]
    D3d11va(Box<D3d11vaSession>),
    Mf(Box<WindowsDecoder>),
}

struct SessionState {
    nonce: [u8; 16],
    last_request: u64,
    next_token: u64,
    decoder: Option<ActiveDecoder>,
    leases: HashMap<u64, SharedBgra>,
    associations: HashMap<u64, u32>,
    needs_key: bool,
    ffmpeg_ready: bool,
}

pub(crate) fn main() -> Result<(), Box<dyn std::error::Error>> {
    // Configure DLL search hardening BEFORE any delay-loaded FFmpeg symbol can be invoked.
    let dll_state = dll_search::configure();

    let args = std::env::args().skip(1).collect::<Vec<_>>();
    match args.as_slice() {
        [info] if info == "--build-info" => print_build_info(&dll_state),
        [probe] if probe == "--probe" => print_probe(&dll_state),
        [pipe, path, pid, owner] if pipe == "--pipe" && pid == "--owner" => {
            let nonce = crate::read_nonce()?;
            run(
                Connection::connect(path, owner.parse()?)?,
                nonce,
                dll_state.ffmpeg_ready,
            )?;
        }
        _ => {
            return Err(
                "usage: tungstn-video-decode-worker --build-info | --probe | --pipe PATH --owner PID"
                    .into(),
            );
        }
    }
    Ok(())
}

fn print_build_info(dll_state: &dll_search::DllSearchState) {
    #[cfg(tungstn_windows_ffmpeg)]
    let ffmpeg_info = if dll_state.ffmpeg_ready {
        Some(ffmpeg::build_info())
    } else {
        None
    };
    #[cfg(not(tungstn_windows_ffmpeg))]
    let ffmpeg_info: Option<serde_json::Value> = None;

    println!(
        "{}",
        serde_json::json!({
            "backend": if dll_state.ffmpeg_ready { "d3d11va" } else { "mf-d3d11" },
            "fallback_backend": "mf-d3d11",
            "protocol": protocol::VERSION,
            "d3d11va_compiled": cfg!(tungstn_windows_ffmpeg),
            "ffmpeg_dlls_ready": dll_state.ffmpeg_ready,
            "ffmpeg_dll_dir": dll_state.ffmpeg_dir.as_ref().map(|p| p.display().to_string()),
            "ffmpeg": ffmpeg_info,
        })
    );
}

fn print_probe(dll_state: &dll_search::DllSearchState) {
    let d3d11va_adapters: Vec<serde_json::Value> = probe_d3d11va_inventory()
        .into_iter()
        .map(|(luid, description, codecs)| {
            serde_json::json!({
                "adapter_luid": luid,
                "description": description,
                "codecs": codecs,
            })
        })
        .collect();

    #[cfg(tungstn_windows_ffmpeg)]
    let (ffmpeg_info, d3d11va_probe) = if dll_state.ffmpeg_ready {
        (Some(ffmpeg::build_info()), Some(probe_d3d11va_decoders()))
    } else {
        (None, None)
    };
    #[cfg(not(tungstn_windows_ffmpeg))]
    let (ffmpeg_info, d3d11va_probe): (Option<serde_json::Value>, Option<serde_json::Value>) =
        (None, None);

    let mf_result = tungstn_video_windows::decoder::probe_decoder();
    let report = match mf_result {
        Ok(frames) => serde_json::json!({
            "backend": if dll_state.ffmpeg_ready { "d3d11va" } else { "mf-d3d11" },
            "mf_backend": "mf-d3d11",
            "hardware_frames": frames.len(),
            "adapter_luid": frames.first().map(|v| &v.texture.adapter_luid),
            "codec": "h264",
            "profile": "constrained-baseline",
            "d3d11va_compiled": cfg!(tungstn_windows_ffmpeg),
            "ffmpeg_dlls_ready": dll_state.ffmpeg_ready,
            "ffmpeg": ffmpeg_info,
            "d3d11va_adapters": d3d11va_adapters,
            "d3d11va_probe": d3d11va_probe,
        }),
        Err(error) => serde_json::json!({
            "backend": if dll_state.ffmpeg_ready { "d3d11va" } else { "mf-d3d11" },
            "mf_backend": "mf-d3d11",
            "hardware_frames": 0,
            "error": error.to_string(),
            "d3d11va_compiled": cfg!(tungstn_windows_ffmpeg),
            "ffmpeg_dlls_ready": dll_state.ffmpeg_ready,
            "ffmpeg": ffmpeg_info,
            "d3d11va_adapters": d3d11va_adapters,
            "d3d11va_probe": d3d11va_probe,
        }),
    };
    println!("{report}");
}

#[cfg(tungstn_windows_ffmpeg)]
fn probe_d3d11va_open(codec: &str) -> serde_json::Value {
    match open_d3d11va_decoder(codec, None) {
        Ok((_decoder, context)) => serde_json::json!({
            "open": true,
            "decode_adapter_luid": context.decode_adapter_luid(),
            "decode_adapter_description": context.decode_adapter_description(),
            "present_adapter_luid": context.present_adapter_luid(),
            "present_adapter_description": context.present_adapter_description(),
            "device_summary": context.device_summary(),
            "cross_adapter": context.is_cross_adapter(),
        }),
        Err(error) => serde_json::json!({
            "open": false,
            "error": error,
        }),
    }
}

#[cfg(tungstn_windows_ffmpeg)]
fn probe_d3d11va_decoders() -> serde_json::Value {
    let av1 = probe_d3d11va_open("av1");
    let hevc = probe_d3d11va_open("hevc");
    let vp9 = probe_d3d11va_open("vp9");
    let h264 = match (
        open_d3d11va_decoder("h264", None),
        tungstn_video_windows::probe_access_units(),
    ) {
        (Ok((mut decoder, mut context)), Ok(units)) => {
            let mut decoded_frames = 0_usize;
            let mut cpu_upload = false;
            let mut decode_error: Option<String> = None;
            for (index, unit) in units.iter().enumerate() {
                let rc = decoder.send(Some(unit.payload()), index as i64 + 1);
                if rc < 0 {
                    decode_error = Some(ffmpeg::error_string(rc));
                    break;
                }
                loop {
                    match decoder.receive() {
                        Ok(frame) => {
                            let res = frame.export_surface(&mut context);
                            drop(frame);
                            match res {
                                Ok((_surface, upload)) => {
                                    decoded_frames += 1;
                                    cpu_upload = upload;
                                }
                                Err(error) => {
                                    decode_error = Some(error.to_string());
                                    break;
                                }
                            }
                        }
                        Err(code) if ffmpeg::is_again(code) || ffmpeg::is_eof(code) => break,
                        Err(code) => {
                            decode_error = Some(ffmpeg::error_string(code));
                            break;
                        }
                    }
                }
                if decode_error.is_some() {
                    break;
                }
            }
            if decode_error.is_none() {
                let _ = decoder.send(None, 0);
                while let Ok(frame) = decoder.receive() {
                    if let Ok((_surface, upload)) = frame.export_surface(&mut context) {
                        decoded_frames += 1;
                        cpu_upload = upload;
                    }
                    drop(frame);
                }
            }
            serde_json::json!({
                "open": true,
                "decode_adapter_luid": context.decode_adapter_luid(),
                "decode_adapter_description": context.decode_adapter_description(),
                "present_adapter_luid": context.present_adapter_luid(),
                "present_adapter_description": context.present_adapter_description(),
                "device_summary": context.device_summary(),
                "cross_adapter": context.is_cross_adapter(),
                "decoded_frames": decoded_frames,
                "cpu_upload": cpu_upload,
                "error": decode_error,
            })
        }
        (Err(error), _) => serde_json::json!({ "open": false, "error": error }),
        (_, Err(error)) => serde_json::json!({ "open": true, "error": error.to_string() }),
    };
    serde_json::json!({ "av1": av1, "h264": h264, "hevc": hevc, "vp9": vp9 })
}

fn send_response(
    pipe: &Connection,
    nonce: [u8; 16],
    request_id: u64,
    event: Event,
) -> io::Result<()> {
    pipe.send(&Response {
        version: protocol::VERSION,
        nonce,
        generation: 1,
        request_id,
        event,
    })
}

fn run(
    pipe: Connection,
    nonce: [u8; 16],
    ffmpeg_ready: bool,
) -> Result<(), Box<dyn std::error::Error>> {
    let mut state = SessionState {
        nonce,
        last_request: 0,
        next_token: 0,
        decoder: None,
        leases: HashMap::new(),
        associations: HashMap::new(),
        needs_key: true,
        ffmpeg_ready,
    };
    let mut last_activity = Instant::now();
    loop {
        if !poll_and_emit_pending(&pipe, &mut state)? {
            return Ok(());
        }
        let request = match pipe.receive::<Request>() {
            Ok(request) => request,
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                // The owner can keep a quiet decoder alive without polling; only bound the
                // initial handshake before Configure completes.
                if last_activity.elapsed() > Duration::from_secs(60) && state.decoder.is_none() {
                    return Err("decoder handshake timeout".into());
                }
                let read_ev = pipe.read_event()?;
                let mut handles = Vec::with_capacity(3);
                handles.push(read_ev);
                handles.extend(pending_gpu_events(&state));
                let _ = wait_many(&handles, Duration::from_millis(50))?;
                continue;
            }
            Err(error) => return Err(error.into()),
        };
        request.validate(&nonce, 1, state.last_request)?;
        state.last_request = request.request_id;
        last_activity = Instant::now();

        match request.operation {
            Operation::Configure {
                codec,
                target_gpu_device,
            } if state.decoder.is_none() => {
                if !handle_configure(&pipe, &mut state, &codec, target_gpu_device.as_deref())? {
                    return Ok(());
                }
            }
            Operation::Input {
                mapping,
                size,
                rtp_timestamp,
                keyframe,
            } => {
                if !handle_input(&pipe, &mut state, mapping, size, rtp_timestamp, keyframe)? {
                    return Ok(());
                }
            }
            Operation::Release { token } => {
                let Some(surface) = state.leases.remove(&token) else {
                    return Err("stale decoder release".into());
                };
                #[cfg(tungstn_windows_ffmpeg)]
                if let Some(ActiveDecoder::D3d11va(session)) = state.decoder.as_mut() {
                    session.context.recycle_surface(surface);
                }
            }
            Operation::Close => return Ok(()),
            _ => return Err("unexpected decoder operation".into()),
        }
    }
}

fn pending_gpu_events(state: &SessionState) -> Vec<std::os::windows::io::BorrowedHandle<'_>> {
    #[cfg(tungstn_windows_ffmpeg)]
    if let Some(ActiveDecoder::D3d11va(session)) = state.decoder.as_ref() {
        return session.context.pending_events();
    }
    #[cfg(not(tungstn_windows_ffmpeg))]
    let _ = state;
    Vec::new()
}

fn poll_and_emit_pending(
    pipe: &Connection,
    state: &mut SessionState,
) -> Result<bool, Box<dyn std::error::Error>> {
    #[cfg(tungstn_windows_ffmpeg)]
    {
        let mut completed = Vec::new();
        if let Some(ActiveDecoder::D3d11va(session)) = state.decoder.as_mut() {
            match session.context.poll_staged() {
                Ok((frames, retired_decode)) => {
                    if retired_decode {
                        session.pending_decode_frame = None;
                    }
                    completed = frames;
                }
                Err(error) => {
                    send_response(
                        pipe,
                        state.nonce,
                        state.last_request,
                        Event::Error {
                            message: error.to_string(),
                        },
                    )?;
                    return Ok(false);
                }
            }
        }
        for frame in completed {
            emit_or_drop_exported(pipe, state, frame)?;
        }
    }
    #[cfg(not(tungstn_windows_ffmpeg))]
    let _ = (pipe, state);
    Ok(true)
}

#[cfg(tungstn_windows_ffmpeg)]
fn emit_or_drop_exported(
    pipe: &Connection,
    state: &mut SessionState,
    exported: ExportedFrame,
) -> Result<(), Box<dyn std::error::Error>> {
    if state.leases.len() >= MAX_ACTIVE_LEASES {
        if let Some(ActiveDecoder::D3d11va(session)) = state.decoder.as_mut() {
            session.context.recycle_surface(exported.texture);
        }
        send_response(
            pipe,
            state.nonce,
            state.last_request,
            Event::Dropped {
                input_id: exported.input_id,
            },
        )?;
        return Ok(());
    }
    emit_shared_bgra_frame(
        pipe,
        state,
        exported.input_id,
        exported.rtp_timestamp,
        exported.texture,
        exported.preparation_us,
        exported.cpu_upload,
    )
}

fn handle_configure(
    pipe: &Connection,
    state: &mut SessionState,
    codec: &str,
    target_gpu_device: Option<&str>,
) -> Result<bool, Box<dyn std::error::Error>> {
    #[cfg(tungstn_windows_ffmpeg)]
    let d3d11va_error: Option<String> = if state.ffmpeg_ready {
        match open_d3d11va_decoder(codec, target_gpu_device) {
            Ok((ffmpeg, context)) => {
                let adapter_luid = context.present_adapter_luid().to_owned();
                let decode_device = context.device_summary();
                send_response(
                    pipe,
                    state.nonce,
                    state.last_request,
                    Event::Configured {
                        adapter_luid,
                        backend: "d3d11va".into(),
                        decode_device: Some(decode_device),
                    },
                )?;
                state.decoder = Some(ActiveDecoder::D3d11va(Box::new(D3d11vaSession {
                    pending_decode_frame: None,
                    ffmpeg,
                    context,
                })));
                return Ok(true);
            }
            Err(error) => Some(error),
        }
    } else {
        None
    };
    #[cfg(not(tungstn_windows_ffmpeg))]
    let d3d11va_error: Option<String> = {
        let _ = (state.ffmpeg_ready, target_gpu_device);
        None
    };

    if codec == "h264" {
        match WindowsDecoder::new() {
            Ok(value) => {
                let description = value.adapter_description().trim();
                let decode_device = if description.is_empty() {
                    value.adapter_luid().to_owned()
                } else {
                    format!("{description} ({})", value.adapter_luid())
                };
                send_response(
                    pipe,
                    state.nonce,
                    state.last_request,
                    Event::Configured {
                        adapter_luid: value.adapter_luid().into(),
                        backend: "mf-d3d11".into(),
                        decode_device: Some(decode_device),
                    },
                )?;
                state.decoder = Some(ActiveDecoder::Mf(Box::new(value)));
                return Ok(true);
            }
            Err(error) => {
                send_response(
                    pipe,
                    state.nonce,
                    state.last_request,
                    Event::Error {
                        message: error.to_string(),
                    },
                )?;
                return Ok(false);
            }
        }
    }

    let message = d3d11va_error
        .unwrap_or_else(|| format!("D3D11VA FFmpeg decoder unavailable for codec {codec}"));
    send_response(
        pipe,
        state.nonce,
        state.last_request,
        Event::Error { message },
    )?;
    Ok(false)
}

#[cfg(tungstn_windows_ffmpeg)]
fn open_d3d11va_decoder(
    codec: &str,
    target_gpu_device: Option<&str>,
) -> Result<(ffmpeg::FfD3d11Decoder, WindowsD3D11DecodeContext), String> {
    let context =
        WindowsD3D11DecodeContext::new(codec, target_gpu_device).map_err(|e| e.to_string())?;
    let decoder = ffmpeg::FfD3d11Decoder::new(codec, &context)?;
    Ok((decoder, context))
}

fn handle_input(
    pipe: &Connection,
    state: &mut SessionState,
    mapping: u64,
    size: u64,
    rtp_timestamp: u32,
    keyframe: bool,
) -> Result<bool, Box<dyn std::error::Error>> {
    if state.decoder.is_none() {
        return Err("decoder not configured".into());
    }
    if state.needs_key && !keyframe {
        return Err("decoder needs an initial keyframe".into());
    }
    state.needs_key = false;
    if state.associations.len() >= MAX_PENDING_INPUTS {
        return Err("decoder association budget exceeded".into());
    }
    let input_id = state.last_request;
    state.associations.insert(input_id, rtp_timestamp);
    let bytes = pipe.read_pixels(mapping, size)?;

    let mut decoder = state.decoder.take().ok_or("decoder not configured")?;
    let result = match &mut decoder {
        #[cfg(tungstn_windows_ffmpeg)]
        ActiveDecoder::D3d11va(session) => {
            decode_d3d11va_input(pipe, state, session, &bytes, input_id)
        }
        ActiveDecoder::Mf(mf) => decode_mf_input(pipe, state, mf, &bytes, input_id),
    };
    state.decoder = Some(decoder);

    if !result? {
        return Ok(false);
    }
    send_response(pipe, state.nonce, input_id, Event::Accepted)?;
    Ok(true)
}

#[cfg(tungstn_windows_ffmpeg)]
fn decode_d3d11va_input(
    pipe: &Connection,
    state: &mut SessionState,
    session: &mut D3d11vaSession,
    bytes: &[u8],
    input_id: u64,
) -> Result<bool, Box<dyn std::error::Error>> {
    let mut rc = session.ffmpeg.send(Some(bytes), input_id as i64);
    if ffmpeg::is_again(rc) {
        if !drain_d3d11va(pipe, state, session)? {
            return Ok(false);
        }
        rc = session.ffmpeg.send(Some(bytes), input_id as i64);
    }
    if rc < 0 {
        send_response(
            pipe,
            state.nonce,
            state.last_request,
            Event::Error {
                message: ffmpeg::error_string(rc),
            },
        )?;
        return Ok(false);
    }
    drain_d3d11va(pipe, state, session)
}

#[cfg(tungstn_windows_ffmpeg)]
fn drain_d3d11va(
    pipe: &Connection,
    state: &mut SessionState,
    session: &mut D3d11vaSession,
) -> Result<bool, Box<dyn std::error::Error>> {
    loop {
        let decoded = match session.ffmpeg.receive() {
            Ok(frame) => frame,
            Err(code) if ffmpeg::is_again(code) || ffmpeg::is_eof(code) => return Ok(true),
            Err(code) => {
                send_response(
                    pipe,
                    state.nonce,
                    state.last_request,
                    Event::Error {
                        message: ffmpeg::error_string(code),
                    },
                )?;
                return Ok(false);
            }
        };
        let started = Instant::now();
        let output_input_id = u64::try_from(decoded.info.input_id)
            .map_err(|_| "decoder output has no input association")?;
        let rtp_timestamp = state
            .associations
            .remove(&output_input_id)
            .ok_or("unknown decoded input")?;
        // Display-order outputs are monotonic in input_id; any older unreturned input was a
        // zero-output / skipped packet and must be explicitly dropped so parent budgets stay exact.
        let mut skipped: Vec<u64> = state
            .associations
            .keys()
            .copied()
            .filter(|&id| id < output_input_id)
            .collect();
        skipped.sort_unstable();
        for skipped_id in skipped {
            state.associations.remove(&skipped_id);
            send_response(
                pipe,
                state.nonce,
                state.last_request,
                Event::Dropped {
                    input_id: skipped_id,
                },
            )?;
        }

        if state.leases.len() >= MAX_ACTIVE_LEASES {
            // Release hardware DPB reference slot immediately when presentation leases are full.
            drop(decoded);
            send_response(
                pipe,
                state.nonce,
                state.last_request,
                Event::Dropped {
                    input_id: output_input_id,
                },
            )?;
            continue;
        }
        if decoded.info.sw_format != DXGI_NV12
            || decoded.info.visible_x != 0
            || decoded.info.visible_y != 0
        {
            drop(decoded);
            send_response(
                pipe,
                state.nonce,
                state.last_request,
                Event::Error {
                    message: "unsupported D3D11VA output surface format or crop origin".into(),
                },
            )?;
            return Ok(false);
        }
        if matches!(decoded.info.transfer, 16 | 18) || decoded.info.primaries == 9 {
            drop(decoded);
            send_response(
                pipe,
                state.nonce,
                state.last_request,
                Event::Error {
                    message: "unsupported HDR transfer or primaries".into(),
                },
            )?;
            return Ok(false);
        }

        let exported = decoded.export_surface_staged(
            &mut session.context,
            output_input_id,
            rtp_timestamp,
            started,
        );
        match exported {
            Ok((frames, retain_decode_surface)) => {
                // Previous frame's decode copy has already retired inside `export_surface_staged`,
                // so replacing `pending_decode_frame` returns its DPB slot while keeping the new
                // frame's texture slice alive until its async decode-GPU copy retires.
                session.pending_decode_frame = retain_decode_surface.then_some(decoded);
                for frame in frames {
                    if state.leases.len() >= MAX_ACTIVE_LEASES {
                        session.context.recycle_surface(frame.texture);
                        send_response(
                            pipe,
                            state.nonce,
                            state.last_request,
                            Event::Dropped {
                                input_id: frame.input_id,
                            },
                        )?;
                    } else {
                        emit_shared_bgra_frame(
                            pipe,
                            state,
                            frame.input_id,
                            frame.rtp_timestamp,
                            frame.texture,
                            frame.preparation_us,
                            frame.cpu_upload,
                        )?;
                    }
                }
            }
            Err(error) => {
                drop(decoded);
                send_response(
                    pipe,
                    state.nonce,
                    state.last_request,
                    Event::Error {
                        message: error.to_string(),
                    },
                )?;
                return Ok(false);
            }
        }
    }
}

fn decode_mf_input(
    pipe: &Connection,
    state: &mut SessionState,
    mf: &mut WindowsDecoder,
    bytes: &[u8],
    input_id: u64,
) -> Result<bool, Box<dyn std::error::Error>> {
    match mf.decode(bytes, input_id, state.leases.len() < MAX_ACTIVE_LEASES) {
        Ok(frames) => {
            for decoded in frames {
                let rtp_timestamp = state
                    .associations
                    .remove(&decoded.input_id)
                    .ok_or("unknown decoded input")?;
                if state.leases.len() >= MAX_ACTIVE_LEASES {
                    send_response(
                        pipe,
                        state.nonce,
                        state.last_request,
                        Event::Dropped {
                            input_id: decoded.input_id,
                        },
                    )?;
                    continue;
                }
                emit_shared_bgra_frame(
                    pipe,
                    state,
                    decoded.input_id,
                    rtp_timestamp,
                    decoded.texture,
                    decoded.preparation_us,
                    false,
                )?;
            }
            // The MFT path is non-reordering: if export was skipped because leases were full,
            // emit Event::Dropped so the parent reclaims its in-flight association & byte budget.
            if state.associations.remove(&input_id).is_some() {
                send_response(
                    pipe,
                    state.nonce,
                    state.last_request,
                    Event::Dropped { input_id },
                )?;
            }
            Ok(true)
        }
        Err(error) => {
            send_response(
                pipe,
                state.nonce,
                state.last_request,
                Event::Error {
                    message: error.to_string(),
                },
            )?;
            Ok(false)
        }
    }
}

fn emit_shared_bgra_frame(
    pipe: &Connection,
    state: &mut SessionState,
    output_input_id: u64,
    rtp_timestamp: u32,
    texture: SharedBgra,
    preparation_us: u32,
    cpu_upload: bool,
) -> Result<(), Box<dyn std::error::Error>> {
    state.next_token = state
        .next_token
        .checked_add(1)
        .ok_or("decoder identity exhausted")?;
    let token = state.next_token;
    let width = texture.resolution.width();
    let height = texture.resolution.height();
    let frame = Frame {
        version: PRESENTATION_PROTOCOL_VERSION,
        nonce: state.nonce,
        generation: 1,
        token,
        track_id: "decoder".into(),
        width,
        height,
        rotation: 0,
        color: Color {
            primaries: 1,
            transfer: 13, // DXGI RGB_FULL_G22_NONE_P709 is sRGB.
            matrix: 0,
            full_range: Some(true),
        },
        preparation_us,
        cpu_readback: false,
        webrtc_deadline_us: 0,
        webrtc_clock_us: 0,
        decode_monotonic_us: monotonic_us(),
        decode_epoch_us: 0,
        mapping_handle: 0,
        size: u64::from(width) * u64::from(height) * 4,
        texture: Some(SharedTexture {
            nt_handle: texture.handle(),
            dxgi_format: DXGI_BGRA8,
            source_format: DXGI_NV12,
            adapter_luid: texture.adapter_luid.clone(),
            subresource: 0,
            cpu_upload,
        }),
    };
    frame.validate(&state.nonce)?;
    send_response(
        pipe,
        state.nonce,
        state.last_request,
        Event::Output {
            input_id: output_input_id,
            rtp_timestamp,
            frame: Box::new(frame),
        },
    )?;
    state.leases.insert(token, texture);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::dll_search;
    use std::path::{Path, PathBuf};

    #[test]
    fn strip_verbatim_prefix_removes_drive_verbatim_and_preserves_unc() {
        assert_eq!(
            dll_search::strip_verbatim_prefix(Path::new(r"\\?\C:\tungstn\bin")),
            PathBuf::from(r"C:\tungstn\bin")
        );
        assert_eq!(
            dll_search::strip_verbatim_prefix(Path::new(r"\\?\UNC\server\share")),
            PathBuf::from(r"\\?\UNC\server\share")
        );
        assert_eq!(
            dll_search::strip_verbatim_prefix(Path::new(r"C:\tungstn\bin")),
            PathBuf::from(r"C:\tungstn\bin")
        );
    }

    #[test]
    fn candidate_ffmpeg_dirs_prioritizes_private_exe_adjacent_bin() {
        let exe_dir = Path::new(r"C:\workspace\target\debug\deps");
        let dirs = dll_search::candidate_ffmpeg_dirs(exe_dir);
        assert_eq!(
            dirs[0],
            PathBuf::from(r"C:\workspace\target\debug\deps\native-video-ffmpeg\bin")
        );
        if cfg!(debug_assertions) {
            assert_eq!(
                dirs[1],
                PathBuf::from(r"C:\workspace\target\debug\native-video-ffmpeg-windows\bin")
            );
            assert_eq!(
                dirs[2],
                PathBuf::from(r"C:\workspace\target\native-video-ffmpeg-windows\bin")
            );

            let build_dir_exe = Path::new(
                r"C:\workspace\target\debug\build\tungstn-video-decode-worker\0123456789abcdef\out",
            );
            let build_dirs = dll_search::candidate_ffmpeg_dirs(build_dir_exe);
            assert_eq!(
                build_dirs[0],
                PathBuf::from(
                    r"C:\workspace\target\debug\build\tungstn-video-decode-worker\0123456789abcdef\out\native-video-ffmpeg\bin"
                )
            );
            assert!(build_dirs.contains(&PathBuf::from(
                r"C:\workspace\target\native-video-ffmpeg-windows\bin"
            )));
        } else {
            assert_eq!(dirs.len(), 1);
        }
    }
}
