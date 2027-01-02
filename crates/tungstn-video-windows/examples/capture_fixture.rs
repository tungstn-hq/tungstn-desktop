//! Captures only a window created by this fixture. Run explicitly on an interactive
//! Windows desktop with the selected codec's experimental flag. Never selects a real app.
#[cfg(windows)]
mod fixture {
    #![allow(
        unsafe_code,
        reason = "audited lifetime of the fixture's own Win32 window"
    )]
    use std::{
        num::{NonZeroU32, NonZeroU64},
        sync::atomic::{AtomicBool, AtomicU32, Ordering},
        time::{Duration, Instant},
    };
    use tungstn_media::{EncodedFrameType, ScreenShareSource, VideoCodec, VideoResolution};
    use tungstn_video_windows::{
        WindowsCaptureOptions, WindowsCaptureSession, WindowsVideoError,
        sources::{self, Identity},
    };
    use windows::{
        Win32::{
            Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM},
            Graphics::Gdi::{
                BeginPaint, EndPaint, FillRect, GRAY_BRUSH, GetStockObject, HBRUSH, InvalidateRect,
                PAINTSTRUCT, WHITE_BRUSH,
            },
            UI::WindowsAndMessaging::*,
        },
        core::w,
    };

    static ANIMATE: AtomicBool = AtomicBool::new(false);
    static PAINTS: AtomicU32 = AtomicU32::new(0);

    struct Window(HWND);
    impl Drop for Window {
        fn drop(&mut self) {
            // SAFETY: fixture creates and destroys its own window on this same UI thread.
            unsafe {
                let _ = DestroyWindow(self.0);
            }
        }
    }
    unsafe extern "system" fn procedure(
        hwnd: HWND,
        message: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        if message == WM_PAINT {
            let mut paint = PAINTSTRUCT::default();
            // SAFETY: WM_PAINT's Begin/End pair and a system-owned stock brush.
            unsafe {
                let dc = BeginPaint(hwnd, &mut paint);
                FillRect(dc, &paint.rcPaint, HBRUSH(GetStockObject(GRAY_BRUSH).0));
                let tick = if ANIMATE.load(Ordering::Relaxed) {
                    PAINTS.fetch_add(1, Ordering::Relaxed)
                } else {
                    0
                };
                let left = (tick * 8 % 1100) as i32;
                FillRect(
                    dc,
                    &RECT {
                        left,
                        top: 80,
                        right: left + 80,
                        bottom: 500,
                    },
                    HBRUSH(GetStockObject(WHITE_BRUSH).0),
                );
                let _ = EndPaint(hwnd, &paint);
            }
            return LRESULT(0);
        }
        // SAFETY: forwards unhandled Win32 window messages unchanged.
        unsafe { DefWindowProcW(hwnd, message, wparam, lparam) }
    }
    fn create_window() -> windows::core::Result<Window> {
        let class = WNDCLASSW {
            lpfnWndProc: Some(procedure),
            lpszClassName: w!("TungstnCaptureFixture"),
            ..Default::default()
        };
        // SAFETY: class/procedure are process-lifetime constants; window lives on this thread.
        unsafe {
            if RegisterClassW(&class) == 0 {
                return Err(windows::core::Error::from_thread());
            }
            let window = CreateWindowExW(
                WINDOW_EX_STYLE::default(),
                class.lpszClassName,
                w!("Tungstn capture test — synthetic window"),
                WS_OVERLAPPEDWINDOW,
                40,
                40,
                if ANIMATE.load(Ordering::Relaxed) {
                    1280
                } else {
                    640
                },
                if ANIMATE.load(Ordering::Relaxed) {
                    760
                } else {
                    400
                },
                None,
                None,
                None,
                None,
            )?;
            let _ = ShowWindow(window, SW_SHOWNOACTIVATE);
            Ok(Window(window))
        }
    }
    fn pump() {
        let mut message = MSG::default();
        // SAFETY: drain only this fixture thread's messages without blocking codec output.
        unsafe {
            while PeekMessageW(&mut message, None, 0, 0, PM_REMOVE).as_bool() {
                let _ = TranslateMessage(&message);
                DispatchMessageW(&message);
            }
        }
    }
    pub async fn run() -> Result<(), Box<dyn std::error::Error>> {
        let profile = std::env::args().any(|arg| arg == "--profile");
        ANIMATE.store(profile, Ordering::Relaxed);
        let window = create_window()?;
        let identity = sources::enumerate()?
            .into_iter()
            .find_map(|entry| match entry.source {
                Identity::WindowsWindow {
                    window: handle,
                    owner_pid,
                    process_started,
                } if handle == (window.0.0 as usize as u64).to_string() => {
                    Some(ScreenShareSource::WindowsWindow {
                        window: NonZeroU64::new(handle.parse().ok()?)?,
                        owner_pid: NonZeroU32::new(owner_pid)?,
                        process_started: NonZeroU64::new(process_started.parse().ok()?)?,
                    })
                }
                _ => None,
            })
            .ok_or("fixture's own window was not enumerated")?;
        let options = WindowsCaptureOptions {
            source: identity,
            codec: if std::env::args().any(|arg| arg == "--av1") {
                VideoCodec::Av1
            } else {
                VideoCodec::H264
            },
            max_resolution: if profile {
                VideoResolution::new(1920, 1200)?
            } else {
                VideoResolution::new(640, 480)?
            },
            max_fps: 60,
            bitrate_bps: if profile { 50_000_000 } else { 4_000_000 },
            shows_cursor: false,
        };
        let (session, mut frames) = WindowsCaptureSession::start(options)?;
        let state = session.subscribe();
        if profile {
            let start = Instant::now();
            let mut next_paint = start;
            let mut last_pts = None;
            let mut last_arrival = None;
            let mut source_intervals = Vec::new();
            let mut arrival_intervals = Vec::new();
            while start.elapsed() < Duration::from_secs(12) {
                if Instant::now() >= next_paint {
                    // SAFETY: repaint only the fixture's own window; the message pump owns it.
                    unsafe {
                        let _ = InvalidateRect(Some(window.0), None, false);
                    }
                    next_paint = Instant::now() + Duration::from_millis(8);
                }
                pump();
                let failure = state.borrow().error.clone();
                if let Some(error) = failure {
                    session.shutdown().await;
                    println!("{:#?}", state.borrow().clone());
                    return Err(error.into());
                }
                while let Ok(frame) = frames.try_recv() {
                    let pts = frame.timestamp().as_micros();
                    let arrival = start.elapsed().as_micros() as u64;
                    if let Some(previous) = last_pts {
                        source_intervals.push(pts - previous);
                    }
                    if let Some(previous) = last_arrival {
                        arrival_intervals.push(arrival - previous);
                    }
                    last_pts = Some(pts);
                    last_arrival = Some(arrival);
                }
                std::thread::sleep(Duration::from_millis(1));
            }
            println!(
                "Motion capture: {} paints, {} outputs in {:.3} s",
                PAINTS.load(Ordering::Relaxed),
                source_intervals.len() + 1,
                start.elapsed().as_secs_f64()
            );
            source_intervals.sort_unstable();
            arrival_intervals.sort_unstable();
            for (name, values) in [
                ("source interval", source_intervals),
                ("delivery interval", arrival_intervals),
            ] {
                if !values.is_empty() {
                    println!(
                        "{name} us: p50={}, p95={}, max={}",
                        values[values.len() / 2],
                        values[values.len() * 95 / 100],
                        values.last().expect("nonempty interval samples")
                    );
                }
            }
            session.shutdown().await;
            println!("{:#?}", state.borrow().clone());
            return Ok(());
        }
        let deadline = Instant::now() + Duration::from_secs(10);
        let mut timestamps = Vec::new();
        let mut recovering = false;
        let mut recovered = false;
        loop {
            pump();
            let failure = state.borrow().error.clone();
            if let Some(error) = failure {
                session.shutdown().await;
                return Err(error.into());
            }
            while let Ok(frame) = frames.try_recv() {
                if let Some(last) = timestamps.last() {
                    assert!(frame.timestamp().as_micros() > *last);
                }
                timestamps.push(frame.timestamp().as_micros());
                if recovering && frame.frame_type() == EncodedFrameType::Key {
                    recovered = true;
                    break;
                }
            }
            if recovered {
                break;
            }
            if !timestamps.is_empty() && !recovering {
                session.set_rate(2_000_000, 30_000);
                session.request_keyframe();
                recovering = true;
            }
            if Instant::now() >= deadline {
                session.shutdown().await;
                return Err("quiet capture/recovery timed out".into());
            }
            std::thread::sleep(Duration::from_millis(2));
        }
        // Resize is an explicit interruption in the first SDR slice, not an implicit source restart.
        // SAFETY: resize only the fixture-owned window, preserving position and focus.
        unsafe {
            SetWindowPos(
                window.0,
                None,
                0,
                0,
                700,
                420,
                SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE,
            )?;
        }
        let deadline = Instant::now() + Duration::from_secs(5);
        while !state.borrow().stopped {
            pump();
            if Instant::now() >= deadline {
                session.shutdown().await;
                return Err("resize did not stop capture".into());
            }
            std::thread::sleep(Duration::from_millis(2));
        }
        assert_eq!(
            state.borrow().error,
            Some(WindowsVideoError::SourceUnavailable)
        );
        session.shutdown().await;
        drop(window);
        assert_eq!(
            sources::revalidate(identity),
            Err(WindowsVideoError::SourceUnavailable)
        );
        println!(
            "WGC fixture: quiet first output, rate/keyframe recovery, ordered timestamps, resize stop, and destroyed-source rejection passed ({} frames)",
            timestamps.len()
        );
        Ok(())
    }
}
#[cfg(windows)]
#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    fixture::run().await
}

#[cfg(not(windows))]
fn main() {}
