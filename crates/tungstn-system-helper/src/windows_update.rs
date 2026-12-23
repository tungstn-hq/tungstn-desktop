//! The UAC target lives in Common Program Files. The elevated process accepts only
//! a Tungstn NSIS installer, signed by its own publisher and certificate.
#![allow(
    unsafe_code,
    reason = "Win32 Authenticode, protected creation, and UAC require FFI"
)]

mod machine_install;
mod signature;

use crate::windows_update_policy::{
    InstallerVersion, Request, UserUpdateVerification, require_machine_elevation,
    require_machine_publisher, require_unelevated_user_update, user_update_verification,
};
use anyhow::{Context, Result, bail, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use sha2::{Digest, Sha512};
use std::{
    ffi::{OsStr, OsString},
    fs::{self, File, OpenOptions},
    io::{self, Seek, Write},
    os::windows::{
        ffi::{OsStrExt, OsStringExt},
        fs::OpenOptionsExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    path::{Component, Path, PathBuf, Prefix},
    process::{Command, Stdio},
    ptr,
};
use windows_sys::{
    Win32::{
        Foundation::{GENERIC_WRITE, INVALID_HANDLE_VALUE, LocalFree, WAIT_OBJECT_0},
        Security::{
            Authorization::{
                ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
            },
            GetTokenInformation, SECURITY_ATTRIBUTES, TOKEN_ELEVATION, TokenElevation,
        },
        Storage::FileSystem::{
            CREATE_NEW, CreateDirectoryW, CreateFileW, FILE_ATTRIBUTE_NORMAL, FILE_SHARE_READ,
            FILE_TYPE_DISK, GetFileType, MOVEFILE_DELAY_UNTIL_REBOOT, MoveFileExW,
        },
        System::{
            Com::CoTaskMemFree,
            Threading::{
                GetCurrentProcess, GetExitCodeProcess, INFINITE, OpenProcessToken,
                WaitForSingleObject,
            },
        },
        UI::Shell::{
            FOLDERID_ProgramData, FOLDERID_ProgramFilesCommonX64, SEE_MASK_NOASYNC,
            SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW, SHGetKnownFolderPath, ShellExecuteExW,
        },
    },
    core::{GUID, w},
};

const MAX_SIZE: u64 = 2 * 1024 * 1024 * 1024;

fn wide(s: &OsStr) -> Result<Vec<u16>> {
    let mut chars: Vec<_> = s.encode_wide().collect();
    ensure!(!chars.contains(&0), "Unexpected NUL");
    chars.push(0);
    Ok(chars)
}

fn local_drive_path(path: &Path) -> Result<()> {
    // Exclude UNC shares, device namespaces and NTFS alternate streams.
    let mut components = path.components();
    ensure!(
        matches!(components.next(), Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_))),
        "A local update path is required"
    );
    ensure!(
        matches!(components.next(), Some(Component::RootDir))
            && components
                .all(|c| matches!(c, Component::Normal(s) if !s.to_string_lossy().contains(':'))),
        "Invalid update path"
    );
    Ok(())
}

fn local_file(path: &Path) -> Result<File> {
    local_drive_path(path)?;
    let file = OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .open(path)?;
    // SAFETY: file owns a live kernel handle for the duration of the query.
    let kind = unsafe { GetFileType(file.as_raw_handle()) };
    ensure!(
        file.metadata()?.is_file() && kind == FILE_TYPE_DISK,
        "Expected a regular installer file"
    );
    Ok(file)
}

fn known_folder(id: &GUID) -> Result<PathBuf> {
    let mut raw = ptr::null_mut();
    // Shell allocates a NUL-terminated path with CoTaskMemAlloc.
    ensure!(
        // SAFETY: id is a valid GUID and raw points to writable result storage.
        unsafe { SHGetKnownFolderPath(id, 0, ptr::null_mut(), &mut raw) } >= 0 && !raw.is_null(),
        "Windows known folder unavailable"
    );
    let mut len = 0;
    // SAFETY: SHGetKnownFolderPath returned a nonnull, NUL-terminated CoTaskMem string.
    unsafe {
        while *raw.add(len) != 0 {
            len += 1;
        }
        let path = OsString::from_wide(std::slice::from_raw_parts(raw, len));
        CoTaskMemFree(raw.cast());
        Ok(path.into())
    }
}

fn machine_helper() -> Result<PathBuf> {
    Ok(known_folder(&FOLDERID_ProgramFilesCommonX64)?.join(r"Tungstn\tungstn-updater.exe"))
}

fn elevated() -> Result<bool> {
    let mut info = TOKEN_ELEVATION::default();
    let mut size = 0;
    let mut handle = ptr::null_mut();
    // SAFETY: the current process pseudo-handle is always valid and handle receives a new token handle.
    let ok = unsafe {
        OpenProcessToken(
            GetCurrentProcess(),
            windows_sys::Win32::Security::TOKEN_QUERY,
            &mut handle,
        )
    };
    ensure!(ok != 0, "Cannot open process token");
    // SAFETY: successful OpenProcessToken transfers handle ownership to the caller.
    let token = unsafe { OwnedHandle::from_raw_handle(handle) };
    // SAFETY: token is live and the output buffer has the required type and size.
    let ok = unsafe {
        GetTokenInformation(
            token.as_raw_handle(),
            TokenElevation,
            (&raw mut info).cast(),
            size_of::<TOKEN_ELEVATION>() as u32,
            &mut size,
        )
    };
    ensure!(
        ok != 0 && size as usize == size_of::<TOKEN_ELEVATION>(),
        "Cannot determine token elevation"
    );
    Ok(info.TokenIsElevated != 0)
}

pub(super) fn run() -> Result<()> {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    if is_direct_uninstaller()? {
        ensure!(
            args.iter()
                .all(|arg| arg.eq_ignore_ascii_case("/allusers") || arg.eq_ignore_ascii_case("/S")),
            "Invalid uninstall options"
        );
        let broker = machine_helper()?;
        let locked = machine_install::trusted_updater(&broker)?;
        signature::verify_helper(&broker, &locked)?;
        let mut command = Command::new(&broker);
        command.arg("request-machine-remove");
        if args.iter().any(|arg| arg.eq_ignore_ascii_case("/S")) {
            command.arg("/S");
        }
        // Exit the installed image before the broker retires its directory.
        command
            .current_dir(broker.parent().context("Missing helper directory")?)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?;
        return Ok(());
    }
    if args.first().is_some_and(|a| a == "request-machine-remove") {
        let quiet = args.len() == 2 && args[1].eq_ignore_ascii_case("/S");
        ensure!(args.len() == 1 || quiet, "Invalid uninstall request");
        return request_remove(quiet);
    }
    if let [action] = args.as_slice() {
        if action == "remove-machine-installation" {
            return remove_machine();
        }
        if action == "retire-machine-helper" {
            ensure!(elevated()?, "Machine cleanup requires elevation");
            // The Apps & Features entry and its UAC child must have exited before Windows
            // releases their executable. Recheck the installation under the lock on every try.
            for _ in 0..150 {
                if machine_install::run("retire-helper", uuid::Uuid::nil()).is_ok() {
                    return Ok(());
                }
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
            bail!("Machine helper is still in use");
        }
    }
    if let [action, operation, id] = args.as_slice()
        && action == "machine-maintenance"
    {
        ensure!(
            elevated()?,
            "Machine maintenance requires an elevated token"
        );
        return machine_install::run(
            operation.to_str().context("Invalid operation")?,
            uuid::Uuid::parse_str(id.to_str().context("Invalid transaction")?)?,
        );
    }
    if let [action, path, publisher] = args.as_slice()
        && (action == "verify-update" || action == "verify-package")
    {
        let path = Path::new(path);
        return signature::verify_installer(
            path,
            &local_file(path)?,
            publisher.to_str().context("Invalid publisher")?,
            if action == "verify-package" {
                InstallerVersion::PackagedRelease
            } else {
                InstallerVersion::Upgrade
            },
        );
    }
    let [action, encoded] = args.as_slice() else {
        bail!("Invalid updater command")
    };
    let encoded = encoded.to_str().context("Invalid updater request")?;
    ensure!(encoded.len() <= 30000, "Oversized update request");
    let request: Request = serde_json::from_slice(&STANDARD.decode(encoded)?)?;
    ensure!(
        (1..=MAX_SIZE).contains(&request.size) && STANDARD.decode(&request.sha512)?.len() == 64,
        "Invalid package digest or size"
    );
    match action.to_str() {
        Some("request-machine-update") => {
            let publisher = require_machine_publisher(
                signature::is_own_binary_signed()?,
                request.publisher.as_deref(),
            )?;
            elevate(encoded, publisher)
        }
        Some("install-machine-update") => {
            require_machine_elevation(elevated()?)?;
            ensure!(
                fs::canonicalize(std::env::current_exe()?)? == fs::canonicalize(machine_helper()?)?,
                "Machine updater must run from Common Program Files"
            );
            let publisher = require_machine_publisher(
                signature::is_own_binary_signed()?,
                request.publisher.as_deref(),
            )?;
            install_machine(&request, publisher)
        }
        Some("install-user-update") => {
            require_unelevated_user_update(elevated()?)?;
            let mut file = local_file(&request.file)?;
            check_hash(&mut file, &request)?;
            match user_update_verification(
                signature::is_own_binary_signed()?,
                request.publisher.as_deref(),
            )? {
                UserUpdateVerification::Authenticode(publisher) => {
                    signature::verify_installer(
                        &request.file,
                        &file,
                        publisher,
                        InstallerVersion::Upgrade,
                    )?;
                }
                UserUpdateVerification::UnsignedIdentityAndVersion => {
                    signature::verify_installer_identity_and_version(
                        &request.file,
                        InstallerVersion::Upgrade,
                    )?;
                }
            }
            launch(&request.file, false, request.restart)
        }
        _ => bail!("Unknown updater command"),
    }
}

fn elevate(encoded: &str, publisher: &str) -> Result<()> {
    machine_install::check_registered_upgrade()?;
    let path = machine_helper()?;
    let locked = machine_install::trusted_updater(&path)?;
    signature::verify_publisher(&path, &locked, publisher)?;
    // The only variable argument crossing UAC is canonical base64.
    elevate_broker(&path, &format!("install-machine-update {encoded}"))
}

pub(super) fn is_direct_uninstaller() -> Result<bool> {
    Ok(std::env::current_exe()?
        .file_name()
        .is_some_and(|name| name.eq_ignore_ascii_case("Uninstall Tungstn Desktop.exe")))
}

fn require_broker() -> Result<PathBuf> {
    let path = machine_helper()?;
    ensure!(
        fs::canonicalize(std::env::current_exe()?)? == fs::canonicalize(&path)?,
        "Machine uninstaller must run from Common Program Files"
    );
    Ok(path)
}

fn request_remove(quiet: bool) -> Result<()> {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        IDYES, MB_DEFBUTTON2, MB_ICONQUESTION, MB_YESNO, MessageBoxW,
    };
    let path = require_broker()?;
    let locked = machine_install::trusted_updater(&path)?;
    signature::verify_helper(&path, &locked)?;
    if !quiet {
        // SAFETY: both strings are static and a null owner is permitted.
        let result = unsafe {
            MessageBoxW(
                ptr::null_mut(),
                w!("Uninstall Tungstn Desktop for all users?"),
                w!("Tungstn Desktop"),
                MB_YESNO | MB_ICONQUESTION | MB_DEFBUTTON2,
            )
        };
        if result != IDYES {
            return Ok(());
        }
    }
    if elevated()? {
        remove_machine()
    } else {
        elevate_broker(&path, "remove-machine-installation")
    }
}

fn remove_machine() -> Result<()> {
    ensure!(elevated()?, "Machine removal requires elevation");
    let path = require_broker()?;
    let mut source = machine_install::trusted_updater(&path)?;
    signature::verify_helper(&path, &source)?;
    let acl = AdminAcl::new()?;
    let stage = StagingDir::create(&acl)?;
    let mut cleanup = stage.new_installer(&acl)?;
    source.rewind()?;
    io::copy(&mut source, &mut cleanup)?;
    cleanup.sync_all()?;
    drop(cleanup);
    let id = uuid::Uuid::new_v4();
    machine_install::run("remove", id)?;
    // Only this short-lived protected copy can retire the live broker after this process exits.
    Command::new(stage.0.join("setup.exe"))
        .arg("retire-machine-helper")
        .current_dir(&stage.0)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;
    Ok(())
}

fn elevate_broker(path: &Path, parameters: &str) -> Result<()> {
    let helper = wide(path.as_os_str())?;
    let directory = wide(
        path.parent()
            .context("Missing helper directory")?
            .as_os_str(),
    )?;
    let params = wide(OsStr::new(parameters))?;
    let mut info = SHELLEXECUTEINFOW {
        cbSize: size_of::<SHELLEXECUTEINFOW>() as u32,
        fMask: SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC,
        lpVerb: w!("runas"),
        lpFile: helper.as_ptr(),
        lpParameters: params.as_ptr(),
        lpDirectory: directory.as_ptr(),
        ..Default::default()
    };
    ensure!(
        // SAFETY: the structure and its NUL-terminated parameters live through this call.
        unsafe { ShellExecuteExW(&mut info) } != 0 && !info.hProcess.is_null(),
        "Updater elevation was declined or failed"
    );
    // SAFETY: SEE_MASK_NOCLOSEPROCESS transferred a nonnull process handle to us.
    let process = unsafe { OwnedHandle::from_raw_handle(info.hProcess) };
    let mut code = 1;
    ensure!(
        // SAFETY: process owns the handle and code is writable status storage.
        unsafe { WaitForSingleObject(process.as_raw_handle(), INFINITE) } == WAIT_OBJECT_0
            // SAFETY: the same owned process handle remains open.
            && unsafe { GetExitCodeProcess(process.as_raw_handle(), &mut code) } != 0
            && code == 0,
        "Elevated updater rejected the installation"
    );
    Ok(())
}

fn check_hash(file: &mut File, request: &Request) -> Result<()> {
    ensure!(
        file.metadata()?.len() == request.size,
        "Update size mismatch"
    );
    file.rewind()?;
    let mut hash = Sha512::new();
    io::copy(file, &mut hash)?;
    ensure!(
        STANDARD.encode(hash.finalize()) == request.sha512,
        "Update digest mismatch"
    );
    Ok(())
}

struct AdminAcl(windows_sys::Win32::Security::PSECURITY_DESCRIPTOR);
impl AdminAcl {
    fn new() -> Result<Self> {
        Self::from_sddl(w!("O:BAG:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)"))
    }
    fn from_sddl(sddl: windows_sys::core::PCWSTR) -> Result<Self> {
        let mut raw = ptr::null_mut();
        // SAFETY: this constant SDDL is NUL-terminated and raw receives the allocated descriptor.
        let result = unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl,
                SDDL_REVISION_1,
                &mut raw,
                ptr::null_mut(),
            )
        };
        ensure!(result != 0, "Cannot construct updater DACL");
        Ok(Self(raw))
    }

    fn attributes(&self) -> SECURITY_ATTRIBUTES {
        SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: self.0,
            bInheritHandle: 0,
        }
    }
}
impl Drop for AdminAcl {
    fn drop(&mut self) {
        // SAFETY: the SDDL conversion allocated this descriptor with LocalAlloc.
        unsafe {
            LocalFree(self.0);
        }
    }
}

struct StagingDir(PathBuf);
impl StagingDir {
    fn create(acl: &AdminAcl) -> Result<Self> {
        let path = known_folder(&FOLDERID_ProgramData)?
            .join(format!("Tungstn-Update-{}", uuid::Uuid::new_v4()));
        let name = wide(path.as_os_str())?;
        // SAFETY: descriptor and terminated pathname live through the atomic create operation.
        let ok = unsafe { CreateDirectoryW(name.as_ptr(), &acl.attributes()) };
        ensure!(ok != 0, "Cannot create protected updater directory");
        Ok(Self(path))
    }

    fn new_installer(&self, acl: &AdminAcl) -> Result<File> {
        let name = wide(self.0.join("setup.exe").as_os_str())?;
        // SAFETY: the descriptor and filename remain valid until CreateFileW returns.
        let handle = unsafe {
            CreateFileW(
                name.as_ptr(),
                GENERIC_WRITE,
                0,
                &acl.attributes(),
                CREATE_NEW,
                FILE_ATTRIBUTE_NORMAL,
                ptr::null_mut(),
            )
        };
        ensure!(
            handle != INVALID_HANDLE_VALUE,
            "Cannot create protected installer"
        );
        // SAFETY: successful CREATE_NEW returned a unique owned kernel file handle.
        Ok(unsafe { File::from_raw_handle(handle) })
    }
}
impl Drop for StagingDir {
    fn drop(&mut self) {
        // Windows holds a running EXE open. Clean up at reboot if it is still in use.
        for (path, directory) in [(self.0.join("setup.exe"), false), (self.0.clone(), true)] {
            let result = if directory {
                fs::remove_dir(&path)
            } else {
                fs::remove_file(&path)
            };
            if let Err(error) = result
                && error.kind() != io::ErrorKind::NotFound
                && let Ok(name) = wide(path.as_os_str())
            {
                // SAFETY: name is a terminated path and null requests delayed deletion.
                unsafe {
                    MoveFileExW(name.as_ptr(), ptr::null(), MOVEFILE_DELAY_UNTIL_REBOOT);
                }
            }
        }
    }
}

// Open the download relative to a fixed volume, refusing all filesystem reparse
// points in the same kernel operation. An elevated process must never follow an
// untrusted junction to a named pipe, device or remote share.
fn open_without_reparse(path: &Path, directory: bool) -> Result<File> {
    use windows_sys::{
        Wdk::{
            Foundation::OBJECT_ATTRIBUTES,
            Storage::FileSystem::{
                FILE_DIRECTORY_FILE, FILE_NON_DIRECTORY_FILE, FILE_OPEN,
                FILE_SYNCHRONOUS_IO_NONALERT, NtCreateFile,
            },
        },
        Win32::{
            Foundation::{OBJ_CASE_INSENSITIVE, OBJ_DONT_REPARSE, UNICODE_STRING},
            Storage::FileSystem::{FILE_FLAG_BACKUP_SEMANTICS, FILE_GENERIC_READ, GetDriveTypeW},
            System::{IO::IO_STATUS_BLOCK, WindowsProgramming::DRIVE_FIXED},
        },
    };
    local_drive_path(path)?;
    let root = path.ancestors().last().context("Missing volume root")?;
    let root_name = wide(root.as_os_str())?;
    ensure!(
        // SAFETY: root_name contains a terminated drive root.
        unsafe { GetDriveTypeW(root_name.as_ptr()) } == DRIVE_FIXED,
        "Expected a fixed local volume"
    );
    let drive = OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
        .open(root)?;
    let relative = path.strip_prefix(root)?;
    let mut units = wide(relative.as_os_str())?;
    let bytes = u16::try_from((units.len() - 1) * 2)?;
    ensure!(bytes != 0, "Missing installer filename");
    let name = UNICODE_STRING {
        Length: bytes,
        MaximumLength: bytes,
        Buffer: units.as_mut_ptr(),
    };
    let attrs = OBJECT_ATTRIBUTES {
        Length: size_of::<OBJECT_ATTRIBUTES>() as u32,
        RootDirectory: drive.as_raw_handle(),
        ObjectName: &name,
        Attributes: OBJ_CASE_INSENSITIVE | OBJ_DONT_REPARSE,
        ..Default::default()
    };
    let mut handle = ptr::null_mut();
    let mut status = IO_STATUS_BLOCK::default();
    // SAFETY: the root handle, counted UTF-16 path, attributes and output buffers live through this synchronous open.
    let rc = unsafe {
        NtCreateFile(
            &mut handle,
            FILE_GENERIC_READ,
            &attrs,
            &mut status,
            ptr::null(),
            0,
            FILE_SHARE_READ,
            FILE_OPEN,
            (if directory {
                FILE_DIRECTORY_FILE
            } else {
                FILE_NON_DIRECTORY_FILE
            }) | FILE_SYNCHRONOUS_IO_NONALERT,
            ptr::null(),
            0,
        )
    };
    ensure!(
        rc >= 0 && !handle.is_null(),
        "Cannot open local update file without redirection"
    );
    // SAFETY: successful synchronous NtCreateFile transferred an owned regular file handle.
    Ok(unsafe { File::from_raw_handle(handle) })
}

fn install_machine(request: &Request, publisher: &str) -> Result<()> {
    machine_install::check_registered_upgrade()?;
    let mut source = open_without_reparse(&request.file, false)?;
    ensure!(
        source.metadata()?.len() == request.size,
        "Update size mismatch"
    );
    let acl = AdminAcl::new()?;
    let directory = StagingDir::create(&acl)?;
    let staged = directory.0.join("setup.exe");
    let mut dest = directory.new_installer(&acl)?;
    io::copy(&mut source, &mut dest)?;
    dest.flush()?;
    drop(dest);
    let mut locked = local_file(&staged)?;
    check_hash(&mut locked, request)?;
    signature::verify_installer(&staged, &locked, publisher, InstallerVersion::Upgrade)?;
    launch(&staged, true, request.restart)
}

fn launch(path: &Path, machine: bool, restart: bool) -> Result<()> {
    let mut command = Command::new(path);
    command
        .current_dir(path.parent().context("Missing installer directory")?)
        .args([
            "--updated",
            "/S",
            if machine { "/allusers" } else { "/currentuser" },
        ]);
    if machine {
        // NSIS extracts plugins through the process temporary directory.
        let staging = path
            .parent()
            .context("Missing protected staging directory")?;
        command.env("TEMP", staging).env("TMP", staging);
    }
    if restart {
        command.arg("--force-run");
    }
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn machine_updates_require_elevation() {
        assert!(require_machine_elevation(false).is_err());
        assert!(require_machine_elevation(true).is_ok());
    }

    #[test]
    fn handoff_digest_rejects_same_size_replacement() -> Result<()> {
        let file =
            std::env::temp_dir().join(format!("tungstn-update-test-{}", uuid::Uuid::new_v4()));
        let request = Request {
            file: file.clone(),
            publisher: None,
            size: 2,
            sha512: STANDARD.encode(Sha512::digest(b"ok")),
            restart: false,
        };
        fs::write(&file, b"ok")?;
        check_hash(&mut open_without_reparse(&file, false)?, &request)?;
        fs::write(&file, b"no")?;
        let result = check_hash(&mut open_without_reparse(&file, false)?, &request);
        fs::remove_file(&file)?;
        ensure!(result.is_err(), "Changed installer was accepted");
        Ok(())
    }
}
