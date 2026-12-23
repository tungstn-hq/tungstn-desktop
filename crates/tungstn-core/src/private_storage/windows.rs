#![allow(
    unsafe_code,
    reason = "Verify the owner and install an owner-only DACL on the opened application file"
)]

use std::{
    ffi::c_void,
    fs::{File, OpenOptions},
    io,
    os::windows::{
        fs::{MetadataExt, OpenOptionsExt},
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    path::Path,
    ptr,
};
use windows_sys::Win32::{
    Foundation::{ERROR_SUCCESS, LocalFree},
    Security::{
        Authorization::{
            ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
            GetSecurityInfo, SDDL_REVISION_1, SE_FILE_OBJECT,
        },
        DACL_SECURITY_INFORMATION, EqualSid, GetTokenInformation, OWNER_SECURITY_INFORMATION,
        PROTECTED_DACL_SECURITY_INFORMATION, SECURITY_MAX_SID_SIZE, SetKernelObjectSecurity,
        TOKEN_QUERY, TOKEN_USER, TokenUser,
    },
    Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS,
        FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES, GetFileInformationByHandle,
        READ_CONTROL, WRITE_DAC,
    },
    System::Threading::{GetCurrentProcess, OpenProcessToken},
};

struct LocalAllocation(*mut c_void);

impl Drop for LocalAllocation {
    fn drop(&mut self) {
        // SAFETY: The Win32 security functions below transfer a LocalAlloc allocation on success.
        unsafe { LocalFree(self.0) };
    }
}

fn verified_owner_sddl(file: &File, directory: bool) -> io::Result<Vec<u16>> {
    let (mut owner, mut descriptor) = (ptr::null_mut(), ptr::null_mut());
    // SAFETY: The file is open with READ_CONTROL. Both outputs live until LocalFree(descriptor).
    let status = unsafe {
        GetSecurityInfo(
            file.as_raw_handle(),
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION,
            &mut owner,
            ptr::null_mut(),
            ptr::null_mut(),
            ptr::null_mut(),
            &mut descriptor,
        )
    };
    if status != ERROR_SUCCESS {
        return Err(io::Error::from_raw_os_error(status as i32));
    }
    let _descriptor = LocalAllocation(descriptor);
    let mut token = ptr::null_mut();
    // SAFETY: OpenProcessToken returns an owned token handle for this process.
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: The successful call transferred ownership of token.
    let token = unsafe { OwnedHandle::from_raw_handle(token) };
    #[repr(C)]
    struct UserBuffer {
        user: TOKEN_USER,
        sid: [u8; SECURITY_MAX_SID_SIZE as usize],
    }
    let mut info = UserBuffer {
        user: TOKEN_USER::default(),
        sid: [0; SECURITY_MAX_SID_SIZE as usize],
    };
    let mut length = 0;
    // SAFETY: The aligned buffer has space for TOKEN_USER and the largest possible SID.
    if unsafe {
        GetTokenInformation(
            token.as_raw_handle(),
            TokenUser,
            (&raw mut info).cast(),
            size_of::<UserBuffer>() as u32,
            &mut length,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: The security descriptor and token information backing both SIDs are still live.
    if owner.is_null() || unsafe { EqualSid(owner, info.user.User.Sid) } == 0 {
        return Err(io::Error::other("Unexpected profile owner"));
    }
    let mut sid = ptr::null_mut();
    // SAFETY: owner is the verified live SID, and sid receives a terminated UTF-16 string.
    if unsafe { ConvertSidToStringSidW(owner, &mut sid) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let _sid = LocalAllocation(sid.cast());
    let prefix = if directory {
        "D:P(A;OICI;FA;;;"
    } else {
        "D:P(A;;FA;;;"
    };
    let mut sddl: Vec<_> = prefix.encode_utf16().collect();
    // SAFETY: ConvertSidToStringSidW returned a terminated string in the retained allocation.
    unsafe {
        while *sid != 0 {
            sddl.push(*sid);
            sid = sid.add(1);
        }
    }
    sddl.extend(")\0".encode_utf16());
    Ok(sddl)
}

pub(super) fn protect_entry(path: &Path, directory: bool) -> io::Result<()> {
    let file = OpenOptions::new()
        .access_mode(WRITE_DAC | READ_CONTROL | FILE_READ_ATTRIBUTES)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    let metadata = file.metadata()?;
    if metadata.is_dir() != directory
        || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    {
        return Err(io::Error::other(
            "Unexpected profile reparse point or file type",
        ));
    }
    if !directory {
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        // SAFETY: The handle stays open throughout validation and the DACL change.
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
            return Err(io::Error::last_os_error());
        }
        if info.nNumberOfLinks != 1 {
            return Err(io::Error::other("Unexpected profile hard link"));
        }
    }

    let sddl = verified_owner_sddl(&file, directory)?;
    let mut descriptor = ptr::null_mut();
    // SAFETY: The owner-specific SDDL is terminated and retained through conversion.
    if unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl.as_ptr(),
            SDDL_REVISION_1,
            &mut descriptor,
            ptr::null_mut(),
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    let descriptor = LocalAllocation(descriptor);
    // SAFETY: The same validated file owns the handle and descriptor is valid.
    if unsafe {
        SetKernelObjectSecurity(
            file.as_raw_handle(),
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            descriptor.0,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hardlinked_files_cannot_receive_private_dacl() -> io::Result<()> {
        let root = tempfile::tempdir()?;
        let target = root.path().join("original");
        let link = root.path().join("alias");
        std::fs::write(&target, b"fixture")?;
        protect_entry(&target, false)?;
        std::fs::hard_link(&target, &link)?;
        assert!(protect_entry(&link, false).is_err());
        Ok(())
    }
}
