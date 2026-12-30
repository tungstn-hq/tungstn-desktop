#[cfg(target_os = "windows")]
fn main() -> Result<(), Box<dyn std::error::Error>> {
    use std::{
        env, io,
        os::windows::{
            io::{AsHandle, AsRawHandle},
            process::CommandExt,
        },
        process::{Command, Stdio},
        time::{Duration, Instant},
    };
    use tungstn_media_presentation_protocol::{
        windows::{Release, parse_nonce},
        windows_decode::{self as protocol, Event, Operation, Request, Response},
        windows_transport::{Connection, Listener, Pixels, ProcessJob},
    };
    let decode_nonce = *uuid::Uuid::new_v4().as_bytes();
    let nonce = parse_nonce(&env::var("TUNGSTN_PRESENTATION_NONCE")?)?;
    let electron = Connection::connect(
        &env::var("TUNGSTN_PRESENTATION_PIPE")?,
        env::var("TUNGSTN_PRESENTATION_PID")?.parse()?,
    )?;
    let path = format!(
        r"\\.\pipe\tungstn-present-decode-fixture-{}",
        std::process::id()
    );
    let mut listener = Listener::new(&path, true)?;
    let binary = env::current_exe()?
        .parent()
        .ok_or("fixture path")?
        .parent()
        .ok_or("debug path")?
        .join("tungstn-video-decode-worker.exe");
    let mut command = Command::new(binary);
    command.env_clear();
    if let Some(root) = env::var_os("SystemRoot") {
        command.env("SystemRoot", root);
    }
    let mut child = command
        .args(["--pipe", &path, "--owner", &std::process::id().to_string()])
        .creation_flags(0x0800_0000)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::inherit())
        .spawn()?;
    let _job = ProcessJob::attach(child.as_handle())?;
    io::Write::write_all(
        &mut child.stdin.take().ok_or("missing decoder stdin")?,
        &decode_nonce,
    )?;
    let deadline = Instant::now() + Duration::from_secs(3);
    let pipe = loop {
        match listener.accept() {
            Ok(pipe) => {
                if pipe.peer_pid() != child.id() {
                    return Err("wrong decoder PID".into());
                }
                break pipe;
            }
            Err((again, error))
                if error.kind() == io::ErrorKind::WouldBlock && Instant::now() < deadline =>
            {
                listener = again;
                std::thread::sleep(Duration::from_millis(2));
            }
            Err((_, error)) => return Err(error.into()),
        }
    };
    let mut id = 0;
    let mut send = |operation| -> Result<u64, io::Error> {
        id += 1;
        pipe.send(&Request {
            version: protocol::VERSION,
            nonce: decode_nonce,
            generation: 1,
            request_id: id,
            operation,
        })?;
        Ok(id)
    };
    let receive = || -> Result<Response, Box<dyn std::error::Error>> {
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            match pipe.receive::<Response>() {
                Ok(reply) => {
                    if reply.version != protocol::VERSION
                        || reply.nonce != decode_nonce
                        || reply.generation != 1
                    {
                        return Err("bad decoder identity".into());
                    }
                    return Ok(reply);
                }
                Err(error)
                    if error.kind() == io::ErrorKind::WouldBlock && Instant::now() < deadline =>
                {
                    std::thread::sleep(Duration::from_millis(2))
                }
                Err(error) => return Err(error.into()),
            }
        }
    };
    send(Operation::Configure {
        codec: "h264".into(),
        target_gpu_device: None,
    })?;
    if !matches!(receive()?.event, Event::Configured { .. }) {
        return Err("decoder initialization failed".into());
    }
    for (index, unit) in tungstn_video_windows::probe_access_units()?
        .into_iter()
        .enumerate()
    {
        let packet = Pixels::new(unit.payload())?;
        let request = send(Operation::Input {
            mapping: packet.handle(),
            size: unit.payload().len() as u64,
            rtp_timestamp: (index as u32 + 1) * 3000,
            keyframe: matches!(unit.frame_type(), tungstn_media::EncodedFrameType::Key),
        })?;
        let reply = receive()?;
        let Event::Output {
            input_id,
            rtp_timestamp,
            mut frame,
        } = reply.event
        else {
            return Err(format!("missing native decoded output: {:?}", reply.event).into());
        };
        if input_id != request || rtp_timestamp != (index as u32 + 1) * 3000 {
            return Err("timestamp association lost".into());
        }
        frame.validate(&decode_nonce)?;
        frame.nonce = nonce;
        let texture = frame.texture.as_mut().ok_or("GPU output required")?;
        let owned = pipe.duplicate_texture(texture.nt_handle)?;
        texture.nt_handle = owned.as_raw_handle() as usize as u64;
        electron.send(&frame)?;
        if !matches!(receive()?.event, Event::Accepted) {
            return Err("missing input acknowledgment".into());
        }
        let deadline = Instant::now() + Duration::from_secs(4);
        loop {
            match electron.receive::<Release>() {
                Ok(release)
                    if release.valid(&nonce)
                        && release.generation == 1
                        && release.token == frame.token
                        && !release.import_failed =>
                {
                    break;
                }
                Ok(_) => return Err("invalid GPU completion".into()),
                Err(error)
                    if error.kind() == io::ErrorKind::WouldBlock && Instant::now() < deadline =>
                {
                    std::thread::sleep(Duration::from_millis(2))
                }
                Err(error) => return Err(error.into()),
            }
        }
        send(Operation::Release { token: frame.token })?;
        drop(owned);
    }
    send(Operation::Close)?;
    if !child.wait()?.success() {
        return Err("decode worker failed".into());
    }
    println!(
        "4 hardware encode/decode frames crossed both authenticated handle boundaries and released after GPU consumption"
    );
    Ok(())
}
#[cfg(not(target_os = "windows"))]
fn main() {}
