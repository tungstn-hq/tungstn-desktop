use crate::{
    Disposition, ENGINE_VERSION, MAX_IMAGE_BYTES, PreparationError as Error, PreparedMedia, Result,
    container::{self, Format},
    exif, report,
};
use std::{
    fs,
    io::{BufWriter, Read, Write},
    ops::Range,
    path::Path,
    process::{Child, Command, Stdio},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::{Duration, Instant},
};

const DIAGNOSTIC_LIMIT: usize = 64 * 1024;
const DEADLINE: Duration = Duration::from_secs(30);

#[cfg(all(test, unix))]
mod tests;

pub(crate) fn prepare(
    bytes: Vec<u8>,
    format: Format,
    executable: &Path,
    cancelled: &AtomicBool,
) -> Result<PreparedMedia> {
    let deadline = Instant::now() + DEADLINE;
    check_cancel(cancelled)?;
    let before = container::inspect(&bytes, format, false)?;
    if matches!(format, Format::Bmp | Format::Tiff) && before.xmp_ranges.is_empty() {
        drop(bytes);
        return finish_compact(before, format, cancelled);
    }
    let directory = crate::staging::Staging::new()?;
    let file = format!("image.{}", format.extension());
    write_native_input(
        &directory.path().join(&file),
        &bytes,
        &before.native_skip_ranges,
    )?;
    let mut xmp_files = Vec::new();
    for (i, range) in before.xmp_ranges.iter().enumerate() {
        let name = format!("metadata-{i}.xmp");
        fs::write(
            directory.path().join(&name),
            bytes.get(range.clone()).ok_or(Error::Invalid)?,
        )
        .map_err(|_| Error::Failed)?;
        xmp_files.push(name);
    }
    drop(bytes);
    let runner = Runner {
        executable,
        directory: directory.path(),
        deadline,
        cancelled,
    };
    let version = runner
        .run(&["-V".into()], false)
        .map_err(|error| match error {
            Error::Invalid | Error::Failed => Error::Unavailable,
            other => other,
        })?;
    if std::str::from_utf8(&version)
        .ok()
        .and_then(|v| v.lines().next())
        != Some(format!("exiv2 {ENGINE_VERSION}").as_str())
    {
        return Err(Error::Unavailable);
    }
    if format == Format::Tiff {
        for name in xmp_files {
            validate_xmp_keys(&runner.run(&["-PXk".into(), name], true)?)?;
        }
        return finish_compact(before, format, cancelled);
    }

    // Inspect keys only for XMP display overrides and unqualified compound JPEGs.
    // Never log native diagnostics or metadata values.
    let xmp = runner.run(&["-PXk".into(), file.clone()], true)?;
    validate_xmp_keys(&xmp)?;

    let mut args = vec!["-PEkycv".into()];
    for field in exif::FIELDS {
        args.extend(["-K".into(), field.key.into()]);
    }
    // These rendering variants need a broader policy before they can be enabled.
    for key in [
        "Exif.Image.InterColorProfile",
        "Exif.Image.YCbCrCoefficients",
        "Exif.Image.ReferenceBlackWhite",
    ] {
        args.extend(["-K".into(), key.into()]);
    }
    args.push(file.clone());
    let display_listing = runner.run(&args, true)?;
    let values = exif::parse_listing(&display_listing)?;
    let mut metadata_removal = before.metadata_removal;
    metadata_removal.retained_count += values.len() as u32;
    metadata_removal.retain_append(&String::from_utf8_lossy(&display_listing));
    let keys = runner.run(&["-u".into(), "-PEIXk".into(), file.clone()], true)?;
    let mut removed_keys = report::removed_keys(&keys)?;
    metadata_removal.removed_count += removed_keys.len() as u32;
    removed_keys.sort_unstable();
    removed_keys.dedup();
    // Keep every native invocation below Windows' command-line limit. Values
    // only go into the local report; they are never parsed into CLI arguments.
    let mut args = vec!["-u".into(), "-PEIXkv".into()];
    let mut args_size = 0;
    for key in removed_keys {
        if key.len() > 4096 {
            metadata_removal.truncated = true;
            continue;
        }
        if args_size + key.len() > 6000 {
            args.push(file.clone());
            let (text, truncated) = runner.run_output(&args, true, true)?;
            metadata_removal.native_details(&text, truncated);
            args.truncate(2);
            args_size = 0;
        }
        args_size += key.len() + 8;
        args.extend(["-K".into(), key]);
    }
    if args.len() > 2 {
        args.push(file.clone());
        let (text, truncated) = runner.run_output(&args, true, true)?;
        metadata_removal.native_details(&text, truncated);
    }
    // Delete entire metadata stores first, preventing unreferenced private data
    // from surviving an in-place EXIF tag deletion. ICC is deliberately excluded.
    runner.run(&["-deixct".into(), "delete".into(), file.clone()], false)?;
    if !values.is_empty() {
        fs::write(
            directory.path().join("display.txt"),
            exif::commands(&values),
        )
        .map_err(|_| Error::Failed)?;
        runner.run(
            &[
                "-m".into(),
                "display.txt".into(),
                "modify".into(),
                file.clone(),
            ],
            false,
        )?;
    }
    check_cancel(cancelled)?;
    let path = directory.path().join(file);
    let length = fs::metadata(&path).map_err(|_| Error::Failed)?.len();
    if length > MAX_IMAGE_BYTES as u64 {
        return Err(Error::TooLarge);
    }
    let bytes = fs::read(path).map_err(|_| Error::Failed)?;
    let after = container::inspect(&bytes, format, true)?;
    if before.rendering != after.rendering {
        return Err(Error::Failed);
    }
    exif::validate(after.exif.as_deref(), &values)?;
    // Report decoding hints from the final serialized PNG, since either native
    // rewriting or our cleanup can invalidate their relative IDAT offsets.
    const DECODING_HINT: &str = "PNG.iDOT (Apple decoding hint)";
    if let Some(range) = &after.png_decoding_hint {
        metadata_removal.retain_binary(DECODING_HINT, &after.bytes[range.clone()]);
    } else if let Some(range) = &before.png_decoding_hint {
        metadata_removal.binary(DECODING_HINT, &before.bytes[range.clone()]);
    }
    check_cancel(cancelled)?;
    Ok(PreparedMedia {
        bytes: after.bytes,
        mime_type: format.mime().into(),
        disposition: Disposition::Sanitized,
        metadata_removal: Some(metadata_removal),
    })
}

fn finish_compact(
    before: container::Container,
    format: Format,
    cancelled: &AtomicBool,
) -> Result<PreparedMedia> {
    // Reparse the actual serialized output, checking the writer as well as the
    // input inventory. Metadata may not survive in unreferenced bytes.
    check_cancel(cancelled)?;
    let verified = container::inspect(&before.bytes, format, false)?;
    if before.rendering != verified.rendering
        || verified.metadata_removal.removed_count != 0
        || before.bytes != verified.bytes
    {
        return Err(Error::Failed);
    }
    check_cancel(cancelled)?;
    Ok(PreparedMedia {
        bytes: before.bytes,
        mime_type: format.mime().into(),
        disposition: Disposition::Sanitized,
        metadata_removal: Some(before.metadata_removal),
    })
}

fn validate_xmp_keys(xmp: &[u8]) -> Result<()> {
    let keys = std::str::from_utf8(xmp).map_err(|_| Error::Invalid)?;
    if keys.lines().any(|key| {
        let key = key.to_ascii_lowercase();
        [
            "orientation",
            "colorspace",
            "iccprofile",
            "gamma",
            "gainmap",
            "hdr",
            "gcamera",
            "container",
            "motionphoto",
            "microvideo",
        ]
        .iter()
        .any(|term| key.contains(term))
    }) {
        Err(Error::Unsupported)
    } else {
        Ok(())
    }
}

struct Runner<'a> {
    executable: &'a Path,
    directory: &'a Path,
    deadline: Instant,
    cancelled: &'a AtomicBool,
}

impl Runner<'_> {
    fn run(&self, args: &[String], empty_print: bool) -> Result<Vec<u8>> {
        self.run_output(args, empty_print, false)
            .map(|(bytes, _)| bytes)
    }

    fn run_output(
        &self,
        args: &[String],
        empty_print: bool,
        truncate_output: bool,
    ) -> Result<(Vec<u8>, bool)> {
        check_cancel(self.cancelled)?;
        if Instant::now() >= self.deadline {
            return Err(Error::Timeout);
        }
        let mut command = Command::new(self.executable);
        command.env_clear();
        #[cfg(windows)]
        if let Some(root) = std::env::var_os("SystemRoot") {
            command.env("SystemRoot", root);
        }
        command
            .args(args)
            .current_dir(self.directory)
            .env("LC_ALL", "C")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000); // CREATE_NO_WINDOW
        }
        let mut child = ManagedChild(command.spawn().map_err(|_| Error::Unavailable)?);
        let overflow = Arc::new(AtomicBool::new(false));
        let stdout_overflow = if truncate_output {
            Arc::new(AtomicBool::new(false))
        } else {
            overflow.clone()
        };
        let stdout = collect(
            child.stdout.take().ok_or(Error::Failed)?,
            stdout_overflow.clone(),
            if truncate_output {
                report::REPORT_LIMIT
            } else {
                DIAGNOSTIC_LIMIT
            },
        );
        let stderr = collect(
            child.stderr.take().ok_or(Error::Failed)?,
            overflow.clone(),
            DIAGNOSTIC_LIMIT,
        );
        let outcome = loop {
            let error = if self.cancelled.load(Ordering::Acquire) {
                Some(Error::Cancelled)
            } else if Instant::now() >= self.deadline {
                Some(Error::Timeout)
            } else if overflow.load(Ordering::Acquire) {
                Some(Error::Failed)
            } else {
                match disk_usage(self.directory) {
                    Ok(size) if size > (MAX_IMAGE_BYTES * 3) as u64 => Some(Error::TooLarge),
                    Ok(_) => None,
                    Err(error) => Some(error),
                }
            };
            if let Some(error) = error {
                let _ = child.kill();
                // Reap before joining readers or removing private staging files.
                let _ = child.wait();
                break Err(error);
            }
            match child.try_wait() {
                Ok(Some(status)) => break Ok(status),
                Ok(None) => thread::sleep(Duration::from_millis(10)),
                Err(_) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    break Err(Error::Failed);
                }
            }
        };
        let stdout = stdout.join().map_err(|_| Error::Failed)??;
        let stderr = stderr.join().map_err(|_| Error::Failed)??;
        let status = outcome?;
        if overflow.load(Ordering::Acquire) || !stderr.is_empty() {
            return Err(Error::Invalid);
        }
        if !status.success() && !(empty_print && status.code() == Some(1) && stdout.is_empty()) {
            return Err(Error::Failed);
        }
        Ok((stdout, stdout_overflow.load(Ordering::Acquire)))
    }
}

// Covers early IO failures and unwinding as well as the normal explicit reap.
struct ManagedChild(Child);
impl std::ops::Deref for ManagedChild {
    type Target = Child;
    fn deref(&self) -> &Child {
        &self.0
    }
}
impl std::ops::DerefMut for ManagedChild {
    fn deref_mut(&mut self) -> &mut Child {
        &mut self.0
    }
}
impl Drop for ManagedChild {
    fn drop(&mut self) {
        if !matches!(self.0.try_wait(), Ok(Some(_))) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
}

fn collect(
    mut pipe: impl Read + Send + 'static,
    overflow: Arc<AtomicBool>,
    limit: usize,
) -> thread::JoinHandle<Result<Vec<u8>>> {
    thread::spawn(move || {
        let mut output = Vec::new();
        let mut buffer = [0; 4096];
        loop {
            let count = pipe.read(&mut buffer).map_err(|_| Error::Failed)?;
            if count == 0 {
                return Ok(output);
            }
            let remaining = limit.saturating_sub(output.len());
            output.extend_from_slice(&buffer[..count.min(remaining)]);
            if count > remaining {
                overflow.store(true, Ordering::Release);
            }
        }
    })
}

fn disk_usage(directory: &Path) -> Result<u64> {
    fs::read_dir(directory)
        .map_err(|_| Error::Failed)?
        .try_fold(0_u64, |sum, entry| {
            let entry = entry.map_err(|_| Error::Failed)?;
            let size = entry.metadata().map_err(|_| Error::Failed)?.len();
            sum.checked_add(size).ok_or(Error::TooLarge)
        })
}

fn check_cancel(cancelled: &AtomicBool) -> Result<()> {
    if cancelled.load(Ordering::Acquire) {
        Err(Error::Cancelled)
    } else {
        Ok(())
    }
}

fn write_native_input(path: &Path, bytes: &[u8], skip_ranges: &[Range<usize>]) -> Result<()> {
    if skip_ranges.is_empty() {
        return fs::write(path, bytes).map_err(|_| Error::Failed);
    }
    let file = fs::File::create(path).map_err(|_| Error::Failed)?;
    let mut writer = BufWriter::new(file);
    let mut cursor = 0;
    for range in skip_ranges {
        if range.start < cursor || range.end > bytes.len() {
            return Err(Error::Failed);
        }
        writer
            .write_all(&bytes[cursor..range.start])
            .map_err(|_| Error::Failed)?;
        cursor = range.end;
    }
    writer
        .write_all(&bytes[cursor..])
        .map_err(|_| Error::Failed)?;
    writer.flush().map_err(|_| Error::Failed)
}
