#![allow(
    unsafe_code,
    reason = "fixture-only WASAPI render of a bounded low-volume synthetic tone"
)]
#[cfg(target_os = "windows")]
#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    use tungstn_audio_windows::{ScreenAudioCaptureSession, WindowsScreenAudioInventory};
    let args = std::env::args().skip(1).collect::<Vec<_>>();
    if args.first().is_some_and(|arg| arg == "--tone") {
        return tone(12);
    }
    let inventory = WindowsScreenAudioInventory::discover_for_owner(1, std::process::id())?;
    if args.as_slice() == ["--probe"] {
        println!(
            "{} native source audio choices",
            inventory.available_targets().count()
        );
        return Ok(());
    }
    let exclude = args.as_slice() == ["--exclude-self"];
    let own_tone =
        exclude.then(|| std::thread::spawn(|| tone(3).map_err(|error| error.to_string())));
    let target = if exclude {
        inventory
            .available_targets()
            .next()
            .ok_or("no system exclusion route")?
            .1
            .clone()
    } else {
        let [mode, peer] = args.as_slice() else {
            return Err("usage: --probe | --tone | --capture-peer PID | --exclude-self".into());
        };
        if mode != "--capture-peer" {
            return Err("unexpected fixture mode".into());
        }
        let peer: u32 = peer.parse()?;
        inventory
            .available_targets()
            .find_map(|(_, target)| {
                let value: serde_json::Value = serde_json::from_str(target.target_object()).ok()?;
                (value["pid"].as_u64() == Some(u64::from(peer))
                    && value["exclude"].as_bool() == Some(false)
                    && target.label().starts_with("audio_fixture "))
                .then(|| target.clone())
            })
            .ok_or("synthetic peer audio process not found")?
    };
    let mut capture = ScreenAudioCaptureSession::start(target).await?;
    let mut energy = 0_f64;
    let mut count = 0_u64;
    let mut crossings = 0_u64;
    let mut negative = false;
    for expected in 1..=200 {
        let frame = tokio::time::timeout(std::time::Duration::from_secs(3), capture.recv()).await?;
        let Some(frame) = frame else {
            capture.stop().await?;
            return Err("source audio ended".into());
        };
        let (sequence, _capture_timestamp_us, samples) = frame.into_parts();
        if sequence != expected || samples.len() != 960 {
            return Err("PCM continuity failed".into());
        }
        for pair in samples.as_chunks::<2>().0 {
            // Hysteresis rejects near-zero resampler/dither noise during startup silence.
            if pair[0] < -200 {
                negative = true;
            }
            if negative && pair[0] > 200 {
                crossings += 1;
                negative = false;
            }
            energy += f64::from(pair[0]).powi(2);
            count += 1;
        }
    }
    capture.stop().await?;
    let rms = (energy / count as f64).sqrt();
    let frequency = crossings as f64 * 48_000.0 / count as f64;
    if exclude {
        own_tone
            .expect("exclusion tone")
            .join()
            .map_err(|_| "tone thread failed")??;
        if rms > 30.0 {
            return Err(format!("exclusion fixture requires quiet other apps: rms={rms}").into());
        }
        println!(
            "WASAPI system exclusion: own generated tone excluded; 200 silent PCM frames; rms={rms:.1}"
        );
        return Ok(());
    }
    if !(100.0..=1800.0).contains(&rms) || !(400.0..=480.0).contains(&frequency) {
        return Err(format!("synthetic PCM mismatch rms={rms:.1} frequency={frequency:.1}").into());
    }
    println!(
        "WASAPI application loopback: 200 consecutive 10-ms stereo frames; rms={rms:.1}, frequency={frequency:.1} Hz; clean stop"
    );
    Ok(())
}
#[cfg(target_os = "windows")]
fn tone(seconds: u64) -> Result<(), Box<dyn std::error::Error>> {
    use std::time::{Duration, Instant};
    use windows::Win32::{Media::Audio::*, System::Com::*};
    // SAFETY: fixture thread owns its COM lifetime and fixed stereo PCM buffers.
    unsafe {
        CoInitializeEx(None, COINIT_MULTITHREADED).ok()?;
        struct Runtime;
        impl Drop for Runtime {
            fn drop(&mut self) {
                // SAFETY: balances fixture MTA initialization after its interfaces drop.
                unsafe {
                    CoUninitialize();
                }
            }
        }
        let _runtime = Runtime;
        let enumerator: IMMDeviceEnumerator =
            CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
        let device = enumerator.GetDefaultAudioEndpoint(eRender, eConsole)?;
        let client: IAudioClient = device.Activate(CLSCTX_ALL, None)?;
        let format = WAVEFORMATEX {
            wFormatTag: 1,
            nChannels: 2,
            nSamplesPerSec: 48_000,
            nAvgBytesPerSec: 192_000,
            nBlockAlign: 4,
            wBitsPerSample: 16,
            cbSize: 0,
        };
        client.Initialize(
            AUDCLNT_SHAREMODE_SHARED,
            AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY,
            1_000_000,
            0,
            &format,
            None,
        )?;
        let render: IAudioRenderClient = client.GetService()?;
        let capacity = client.GetBufferSize()?;
        if capacity > 48_000 {
            return Err("unbounded fixture buffer".into());
        }
        client.Start()?;
        let mut sample = 0_u64;
        let until = Instant::now() + Duration::from_secs(seconds);
        while Instant::now() < until {
            let frames = capacity.saturating_sub(client.GetCurrentPadding()?);
            if frames > 0 {
                let pointer = render.GetBuffer(frames)?;
                let samples =
                    std::slice::from_raw_parts_mut(pointer.cast::<i16>(), frames as usize * 2);
                for pair in samples.as_chunks_mut::<2>().0 {
                    let value = ((sample as f64 * std::f64::consts::TAU * 440.0 / 48_000.0).sin()
                        * 1200.0) as i16;
                    pair.fill(value);
                    sample += 1;
                }
                render.ReleaseBuffer(frames, 0)?;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        client.Stop()?;
    }
    Ok(())
}
#[cfg(not(target_os = "windows"))]
fn main() {}
