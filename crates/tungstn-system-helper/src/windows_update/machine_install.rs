//! Machine installations extract into a new protected sibling before replacing the
//! registered installation. None of the previous installation's code is executed.
use super::{AdminAcl, known_folder, open_without_reparse, wide};
use anyhow::{Context, Result, bail, ensure};
use std::{
    fs::{self, File, OpenOptions},
    io,
    os::windows::{fs::OpenOptionsExt, io::AsRawHandle},
    path::{Path, PathBuf},
    ptr,
};
use uuid::Uuid;
use windows_sys::{
    Win32::{
        Foundation::{
            ERROR_FILE_NOT_FOUND, ERROR_PATH_NOT_FOUND, ERROR_SUCCESS, GENERIC_ALL, GENERIC_WRITE,
            LocalFree,
        },
        Security::{
            ACCESS_ALLOWED_ACE, ACE_HEADER,
            Authorization::{ConvertSidToStringSidW, GetSecurityInfo, SE_FILE_OBJECT},
            DACL_SECURITY_INFORMATION, GetAce, INHERIT_ONLY_ACE, OWNER_SECURITY_INFORMATION, PSID,
        },
        Storage::FileSystem::{
            CreateDirectoryW, DELETE, FILE_ADD_FILE, FILE_ADD_SUBDIRECTORY, FILE_DELETE_CHILD,
            FILE_WRITE_ATTRIBUTES, FILE_WRITE_EA, WRITE_DAC, WRITE_OWNER,
        },
        System::Registry::{
            HKEY_LOCAL_MACHINE, KEY_QUERY_VALUE, KEY_SET_VALUE, KEY_WOW64_64KEY, REG_SZ,
            RRF_RT_REG_SZ, RRF_SUBKEY_WOW6464KEY, RegCloseKey, RegCreateKeyExW, RegDeleteKeyExW,
            RegFlushKey, RegGetValueW, RegSetValueExW,
        },
        UI::Shell::{
            FOLDERID_CommonPrograms, FOLDERID_ProgramFilesCommonX64, FOLDERID_ProgramFilesX64,
            FOLDERID_PublicDesktop,
        },
    },
    core::w,
};

const APP: &str = "Tungstn Desktop";
const EXE: &str = "Tungstn Desktop.exe";
const LINK: &str = "Tungstn Desktop.lnk";

struct LocalAllocation(*mut std::ffi::c_void);
impl Drop for LocalAllocation {
    fn drop(&mut self) {
        // SAFETY: the Win32 APIs below return a single LocalAlloc allocation.
        unsafe {
            LocalFree(self.0);
        }
    }
}

fn privileged_sid(sid: PSID) -> Result<bool> {
    let mut raw = ptr::null_mut();
    ensure!(
        // SAFETY: sid belongs to a live OS security descriptor.
        unsafe { ConvertSidToStringSidW(sid, &mut raw) } != 0,
        "Invalid trustee"
    );
    let _allocation = LocalAllocation(raw.cast());
    let mut len = 0;
    // SAFETY: ConvertSidToStringSidW returns a terminated UTF-16 SID.
    let value = unsafe {
        while *raw.add(len) != 0 {
            len += 1;
        }
        String::from_utf16(std::slice::from_raw_parts(raw, len))?
    };
    Ok(matches!(
        value.as_str(),
        "S-1-5-18"
            | "S-1-5-32-544"
            | "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464"
    ))
}

fn protected(file: &File, writable_children: bool) -> Result<()> {
    let (mut owner, mut acl, mut descriptor) = (ptr::null_mut(), ptr::null_mut(), ptr::null_mut());
    // SAFETY: all outputs receive OS-owned pointers into descriptor, and the file is open.
    let rc = unsafe {
        GetSecurityInfo(
            file.as_raw_handle(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION | OWNER_SECURITY_INFORMATION,
            &mut owner,
            ptr::null_mut(),
            &mut acl,
            ptr::null_mut(),
            &mut descriptor,
        )
    };
    ensure!(
        rc == ERROR_SUCCESS,
        "Cannot verify machine installation permissions"
    );
    let _allocation = LocalAllocation(descriptor);
    ensure!(
        !owner.is_null() && privileged_sid(owner)? && !acl.is_null(),
        "Unprotected installation owner or DACL"
    );
    let mut writes = GENERIC_ALL
        | GENERIC_WRITE
        | DELETE
        | WRITE_DAC
        | WRITE_OWNER
        | FILE_DELETE_CHILD
        | FILE_WRITE_ATTRIBUTES
        | FILE_WRITE_EA;
    if !writable_children {
        writes |= FILE_ADD_FILE | FILE_ADD_SUBDIRECTORY;
    }
    // SAFETY: GetSecurityInfo supplied a valid ACL inside the retained descriptor.
    let count = unsafe { (*acl).AceCount };
    for index in 0..count {
        let mut raw = ptr::null_mut();
        ensure!(
            // SAFETY: the index is bounded by the OS-supplied ACE count.
            unsafe { GetAce(acl, index.into(), &mut raw) } != 0 && !raw.is_null(),
            "Invalid installation DACL"
        );
        // SAFETY: each validated ACE starts with this common header.
        let header = unsafe { &*raw.cast::<ACE_HEADER>() };
        if u32::from(header.AceFlags) & INHERIT_ONLY_ACE != 0 || header.AceType == 1 {
            continue;
        }
        ensure!(
            header.AceType == 0 && usize::from(header.AceSize) >= size_of::<ACCESS_ALLOWED_ACE>(),
            "Unsupported installation DACL"
        );
        // SAFETY: GetAce returned an ACCESS_ALLOWED_ACE with an inline SID.
        let ace = unsafe { &*raw.cast::<ACCESS_ALLOWED_ACE>() };
        if ace.Mask & writes != 0 {
            ensure!(
                privileged_sid((&raw const ace.SidStart).cast_mut().cast())?,
                "Machine installation is writable by a non-administrator"
            );
        }
    }
    Ok(())
}

fn protected_folder(path: &Path) -> Result<()> {
    let drive = path.ancestors().last().context("Missing drive root")?;
    let handle = OpenOptions::new()
        .read(true)
        .custom_flags(
            windows_sys::Win32::Storage::FileSystem::FILE_FLAG_BACKUP_SEMANTICS
                | windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT,
        )
        .open(drive)?;
    protected(&handle, true)?;
    // Ancestors can allow other child directories to be created. Replacing our
    // existing child or changing the directory's permissions must be privileged.
    for ancestor in path
        .ancestors()
        .filter(|p| p.parent().is_some())
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
    {
        protected(&open_without_reparse(ancestor, true)?, ancestor != path)?;
    }
    Ok(())
}

const INSTALL_KEY: windows_sys::core::PCWSTR = w!("Software\\e64b67b1-7f99-58a3-89b3-06a7b2c47917");
const UNINSTALL_KEY: windows_sys::core::PCWSTR = w!(
    "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\e64b67b1-7f99-58a3-89b3-06a7b2c47917"
);

fn publish_identity(target: &Path) -> Result<()> {
    let value = wide(target.as_os_str())?;
    let bytes = u32::try_from(value.len() * size_of::<u16>())?;
    let mut key = ptr::null_mut();
    // SAFETY: the registry view and key name are fixed, and key receives a new handle.
    let rc = unsafe {
        RegCreateKeyExW(
            HKEY_LOCAL_MACHINE,
            INSTALL_KEY,
            0,
            ptr::null(),
            0,
            KEY_SET_VALUE | KEY_QUERY_VALUE | KEY_WOW64_64KEY,
            ptr::null(),
            &mut key,
            ptr::null_mut(),
        )
    };
    ensure!(
        rc == ERROR_SUCCESS,
        "Cannot create machine installation identity: {rc}"
    );
    // SAFETY: key is open and value contains exactly bytes bytes including its terminating NUL.
    let rc = unsafe {
        RegSetValueExW(
            key,
            w!("InstallLocation"),
            0,
            REG_SZ,
            value.as_ptr().cast(),
            bytes,
        )
    };
    // Flush the recovery identity before making the new installation visible on disk.
    let rc = if rc == ERROR_SUCCESS {
        // SAFETY: the successful registry create supplied a live registry handle.
        unsafe { RegFlushKey(key) }
    } else {
        rc
    };
    // SAFETY: the create call transferred one handle to this function.
    unsafe { RegCloseKey(key) };
    ensure!(
        rc == ERROR_SUCCESS,
        "Cannot publish machine installation identity: {rc}"
    );
    Ok(())
}

fn unregister() -> Result<()> {
    for key in [UNINSTALL_KEY, INSTALL_KEY] {
        // SAFETY: both names are fixed, flat product keys in the 64-bit machine view.
        let rc = unsafe { RegDeleteKeyExW(HKEY_LOCAL_MACHINE, key, KEY_WOW64_64KEY, 0) };
        ensure!(
            matches!(
                rc,
                ERROR_SUCCESS | ERROR_FILE_NOT_FOUND | ERROR_PATH_NOT_FOUND
            ),
            "Cannot retire machine registration: {rc}"
        );
    }
    Ok(())
}

fn registered() -> Result<Option<PathBuf>> {
    let mut buf = vec![0u16; 32768];
    let mut size = (buf.len() * 2) as u32;
    // SAFETY: the 64-bit machine key and value are constants, and buf has size bytes.
    let rc = unsafe {
        RegGetValueW(
            HKEY_LOCAL_MACHINE,
            INSTALL_KEY,
            w!("InstallLocation"),
            RRF_RT_REG_SZ | RRF_SUBKEY_WOW6464KEY,
            ptr::null_mut(),
            buf.as_mut_ptr().cast(),
            &mut size,
        )
    };
    if matches!(rc, ERROR_FILE_NOT_FOUND | ERROR_PATH_NOT_FOUND) {
        return Ok(None);
    }
    ensure!(
        rc == ERROR_SUCCESS && size >= 4 && size.is_multiple_of(2),
        "Invalid machine installation registration"
    );
    let value = &buf[..size as usize / 2];
    ensure!(
        value.last() == Some(&0) && !value[..value.len() - 1].contains(&0),
        "Invalid registered path"
    );
    Ok(Some(String::from_utf16(&value[..value.len() - 1])?.into()))
}

fn exists(path: &Path) -> Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.into()),
    }
}

fn new_directory(path: &Path) -> Result<()> {
    let acl = AdminAcl::from_sddl(w!(
        "O:BAG:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;GRGX;;;BU)"
    ))?;
    let name = wide(path.as_os_str())?;
    ensure!(
        // SAFETY: the terminated filename and descriptor live through this atomic create.
        unsafe { CreateDirectoryW(name.as_ptr(), &acl.attributes()) } != 0,
        "Cannot create protected installation directory"
    );
    Ok(())
}

fn check_tree(path: &Path) -> Result<()> {
    protected(&open_without_reparse(path, true)?, false)?;
    for entry in fs::read_dir(path)? {
        let entry = entry?;
        let ty = entry.file_type()?;
        if ty.is_dir() {
            check_tree(&entry.path())?;
        } else {
            ensure!(ty.is_file(), "Unexpected link or device in machine package");
            protected(&open_without_reparse(&entry.path(), false)?, false)?;
        }
    }
    Ok(())
}

pub(super) fn trusted_updater(path: &Path) -> Result<File> {
    protected_folder(path.parent().context("Invalid machine helper path")?)?;
    let file = open_without_reparse(path, false)?;
    protected(&file, false)?;
    Ok(file)
}

fn prepare_ancillary_targets() -> Result<PathBuf> {
    let common = known_folder(&FOLDERID_ProgramFilesCommonX64)?;
    protected_folder(&common)?;
    let directory = common.join("Tungstn");
    if !exists(&directory)? {
        new_directory(&directory)?;
    }
    protected_folder(&directory)?;
    Ok(directory)
}

fn install_links(target: &Path) {
    let link = target.join("machine-start-menu.lnk");
    for id in [&FOLDERID_CommonPrograms, &FOLDERID_PublicDesktop] {
        let result = (|| -> Result<()> {
            let dir = known_folder(id)?;
            protected_folder(&dir)?;
            let dest = dir.join(LINK);
            // A random fresh file prevents writes through an existing shortcut or hardlink.
            let temp = dir.join(format!(".tungstn-{}.lnk", Uuid::new_v4()));
            let mut input = File::open(&link)?;
            let mut output = File::create_new(&temp)?;
            if let Err(error) = protected(&output, false) {
                drop(output);
                let _ = fs::remove_file(&temp);
                return Err(error);
            }
            io::copy(&mut input, &mut output)?;
            drop(output);
            if let Err(err) = fs::rename(&temp, &dest) {
                let _ = fs::remove_file(&temp);
                return Err(err.into());
            }
            Ok(())
        })();
        if let Err(error) = result {
            eprintln!("Machine shortcut skipped: {error}");
        }
    }
    let _ = fs::remove_file(link);
}

fn canonical_installation(root: &Path) -> Result<(PathBuf, bool)> {
    let target = root.join(APP);
    let registration = registered()?;
    if let Some(path) = &registration {
        ensure!(
            path.as_os_str().eq_ignore_ascii_case(target.as_os_str()),
            "Custom machine installation requires administrator migration"
        );
    }
    Ok((target, registration.is_some()))
}

pub(super) fn check_registered_upgrade() -> Result<()> {
    let (target, registered) = canonical_installation(&known_folder(&FOLDERID_ProgramFilesX64)?)?;
    ensure!(registered, "Missing machine registration");
    protected_folder(&target)?;
    protected(&open_without_reparse(&target.join(EXE), false)?, false)
}

fn retire_backup(root: &Path, backup: &Path) -> Result<()> {
    // Cleanup can encounter busy old files. Never partially erase the directory
    // reserved for crash recovery. Only a complete previous install uses that name.
    let retired = root.join(format!(".tungstn-retired-{}", Uuid::new_v4()));
    fs::rename(backup, &retired)?;
    let _ = fs::remove_dir_all(retired);
    Ok(())
}

pub(super) fn run(operation: &str, id: Uuid) -> Result<()> {
    let root = known_folder(&FOLDERID_ProgramFilesX64)?;
    protected_folder(&root)?;
    // The file is a persistent lock under Program Files. An interrupted process
    // releases its share-denying handle automatically.
    let lock = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .share_mode(0)
        .custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT)
        .open(root.join(".tungstn-machine-maintenance.lock"))?;
    protected(&lock, false)?;
    let (target, registered) = canonical_installation(&root)?;
    let stage = root.join(format!(".tungstn-install-{}", id.braced()));
    let backup = root.join(".tungstn-previous-install");
    if exists(&backup)? {
        protected_folder(&backup)?;
        ensure!(
            registered && open_without_reparse(&backup.join(EXE), false).is_ok(),
            "Unrecognized machine recovery directory"
        );
        if !exists(&target)? && registered {
            fs::rename(&backup, &target)?;
        } else {
            retire_backup(&root, &backup)?;
        }
    }
    if operation == "discard" {
        if exists(&stage)? {
            protected_folder(&stage)?;
            fs::remove_dir_all(&stage)?;
        }
        return Ok(());
    }
    let existing = exists(&target)?;
    if operation == "retire-helper" {
        // A newer installer may have acquired the lock since removal. Its broker must survive.
        if !registered && !existing {
            let helper = super::machine_helper()?;
            let parent = helper
                .parent()
                .context("Missing machine helper directory")?;
            if exists(parent)? {
                protected_folder(parent)?;
                if exists(&helper)? {
                    drop(trusted_updater(&helper)?);
                    fs::remove_file(&helper)?;
                }
                let _ = fs::remove_dir(parent);
            }
        }
        return Ok(());
    }
    if existing {
        protected_folder(&target)?;
        ensure!(
            registered && open_without_reparse(&target.join(EXE), false).is_ok(),
            "Refusing to replace an unregistered installation"
        );
    }
    match operation {
        "begin" | "begin-upgrade" => {
            ensure!(
                operation != "begin-upgrade" || existing,
                "Registered machine installation required for update"
            );
            new_directory(&stage)
        }
        "commit" | "commit-upgrade" => {
            check_tree(&stage)?;
            ensure!(
                exists(&stage.join(EXE))? && exists(&stage.join("resources/app.asar"))?,
                "Incomplete machine package"
            );
            if operation == "commit-upgrade" {
                ensure!(existing, "Registered installation required for upgrade");
                // Another authorized installer may have finished since broker verification.
                // Compare under the machine lock before publishing this staging directory.
                super::signature::require_newer_file(&target.join(EXE), &stage.join(EXE))?;
            }
            let helpers = prepare_ancillary_targets()?;
            let helper = stage.join("resources/tungstn-system-helper.exe");
            let updater = helpers.join("tungstn-updater.exe");
            let temp = helpers.join(format!(".updater-{}.exe", id.braced()));
            let mut file = File::create_new(&temp)?;
            io::copy(&mut File::open(helper)?, &mut file)?;
            file.sync_all()?;
            protected(&file, false)?;
            drop(file);
            if existing {
                fs::rename(&target, &backup).context("Close Tungstn before upgrading")?;
            } else {
                // The visible first installation must already have a trusted broker and durable
                // recovery identity, even if NSIS never gets to publish its Apps & Features data.
                if !registered {
                    publish_identity(&target)?;
                }
                fs::rename(&temp, &updater)?;
            }
            if let Err(err) = fs::rename(&stage, &target) {
                if existing {
                    fs::rename(&backup, &target)?;
                }
                let _ = fs::remove_file(&temp);
                return Err(err.into());
            }
            if existing && let Err(err) = fs::rename(&temp, &updater) {
                fs::rename(&target, &stage)?;
                fs::rename(&backup, &target)?;
                let _ = fs::remove_file(&temp);
                return Err(err.into());
            }
            install_links(&target);
            // Windows remove_dir_all deletes reparse points themselves using directory-relative handles.
            if existing {
                let _ = retire_backup(&root, &backup);
            }
            Ok(())
        }
        "remove" => {
            ensure!(
                registered,
                "Registered machine installation required for removal"
            );
            if existing {
                let retired = root.join(format!(".tungstn-uninstall-{}", id.braced()));
                fs::rename(&target, &retired).context("Close Tungstn before uninstalling")?;
                let _ = fs::remove_dir_all(&retired);
            }
            unregister()?;
            for id in [&FOLDERID_CommonPrograms, &FOLDERID_PublicDesktop] {
                let folder = known_folder(id)?;
                if protected_folder(&folder).is_ok() {
                    let _ = fs::remove_file(folder.join(LINK));
                }
            }
            Ok(())
        }
        _ => bail!("Invalid machine maintenance operation"),
    }
}
