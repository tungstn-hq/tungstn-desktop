//! Isolated system MFT decoder. Owns decoder-reference surfaces separately from
//! immutable presentation allocations, retained until authenticated release.
use std::{
    collections::HashMap,
    io,
    time::{Duration, Instant},
};
use tungstn_media_presentation_protocol::{
    PRESENTATION_PROTOCOL_VERSION,
    windows::{Color, DXGI_BGRA8, DXGI_NV12, Frame, SharedTexture},
    windows_decode::{self as protocol, Event, Operation, Request, Response},
    windows_transport::{Connection, monotonic_us},
};
use tungstn_video_windows::{decoder::WindowsDecoder, presentation::SharedBgra};

pub fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args = std::env::args().skip(1).collect::<Vec<_>>();
    match args.as_slice() {
        [info] if info == "--build-info" => println!(
            "{}",
            serde_json::json!({"backend":"mf-d3d11", "protocol":protocol::VERSION})
        ),
        [probe] if probe == "--probe" => {
            let result = tungstn_video_windows::decoder::probe_decoder();
            println!(
                "{}",
                match result {
                    Ok(frames) =>
                        serde_json::json!({"backend":"mf-d3d11", "hardware_frames":frames.len(),
                    "adapter_luid":frames.first().map(|v| &v.texture.adapter_luid), "codec":"h264", "profile":"constrained-baseline"}),
                    Err(error) =>
                        serde_json::json!({"backend":"mf-d3d11", "hardware_frames":0,"error":error.to_string()}),
                }
            );
        }
        [pipe, path, pid, owner] if pipe == "--pipe" && pid == "--owner" => {
            let nonce = crate::read_nonce()?;
            run(Connection::connect(path, owner.parse()?)?, nonce)?;
        }
        _ => {
            return Err(
                "usage: tungstn-video-decode-worker --probe | --pipe PATH --owner PID".into(),
            );
        }
    }
    Ok(())
}
fn run(pipe: Connection, nonce: [u8; 16]) -> Result<(), Box<dyn std::error::Error>> {
    let (mut last, mut token) = (0, 0_u64);
    let mut decoder = None::<WindowsDecoder>;
    let mut leases = HashMap::<u64, SharedBgra>::new();
    let mut associations = HashMap::<u64, u32>::new();
    let mut needs_key = true;
    let mut last_activity = Instant::now();
    loop {
        let request = match pipe.receive::<Request>() {
            Ok(request) => request,
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                // The owner can keep a quiet decoder alive by sending no-op releases
                // only for existing leases; inactivity alone is not a source restart.
                if last_activity.elapsed() > Duration::from_secs(60) && decoder.is_none() {
                    return Err("decoder handshake timeout".into());
                }
                std::thread::sleep(Duration::from_millis(2));
                continue;
            }
            Err(error) => return Err(error.into()),
        };
        request.validate(&nonce, 1, last)?;
        last = request.request_id;
        last_activity = Instant::now();
        let reply = |event| {
            pipe.send(&Response {
                version: protocol::VERSION,
                nonce,
                generation: 1,
                request_id: last,
                event,
            })
        };
        match request.operation {
            Operation::Configure if decoder.is_none() => match WindowsDecoder::new() {
                Ok(value) => {
                    reply(Event::Configured {
                        adapter_luid: value.adapter_luid().into(),
                    })?;
                    decoder = Some(value);
                }
                Err(error) => {
                    reply(Event::Error {
                        message: error.to_string(),
                    })?;
                    return Ok(());
                }
            },
            Operation::Input {
                mapping,
                size,
                rtp_timestamp,
                keyframe,
            } => {
                let decoder = decoder.as_mut().ok_or("decoder not configured")?;
                if needs_key && !keyframe {
                    return Err("decoder needs an initial keyframe".into());
                }
                needs_key = false;
                if associations.len() >= 16 {
                    return Err("decoder association budget exceeded".into());
                }
                associations.insert(last, rtp_timestamp);
                let bytes = pipe.read_pixels(mapping, size)?;
                match decoder.decode(&bytes, last, leases.len() < 3) {
                    Ok(frames) => {
                        for decoded in frames {
                            let rtp_timestamp = associations
                                .remove(&decoded.input_id)
                                .ok_or("unknown decoded input")?;
                            if leases.len() >= 3 {
                                continue;
                            }
                            token = token.checked_add(1).ok_or("decoder identity exhausted")?;
                            let texture = decoded.texture;
                            let width = texture.resolution.width();
                            let height = texture.resolution.height();
                            let frame = Frame {
                                version: PRESENTATION_PROTOCOL_VERSION,
                                nonce,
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
                                preparation_us: decoded.preparation_us,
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
                                    cpu_upload: false,
                                }),
                            };
                            frame.validate(&nonce)?;
                            reply(Event::Output {
                                input_id: decoded.input_id,
                                rtp_timestamp,
                                frame: Box::new(frame),
                            })?;
                            leases.insert(token, texture);
                        }
                    }
                    Err(error) => {
                        reply(Event::Error {
                            message: error.to_string(),
                        })?;
                        return Ok(());
                    }
                }
                // The first route is non-reordering. A decoder that buffers unexpectedly
                // fails closed, requesting SDK fallback instead of corrupting associations.
                associations.remove(&last);
                reply(Event::Complete)?;
            }
            Operation::Release { token } => {
                if leases.remove(&token).is_none() {
                    return Err("stale decoder release".into());
                }
            }
            Operation::Close => return Ok(()),
            _ => return Err("unexpected decoder operation".into()),
        }
    }
}
