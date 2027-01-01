#![allow(
    unsafe_code,
    reason = "Query available free disk space on the staging volume via Win32 GetDiskFreeSpaceExW"
)]

use std::{io, os::windows::ffi::OsStrExt, path::Path, ptr};

use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;

pub(super) fn available_disk_space_bytes(path: &Path) -> io::Result<u64> {
    let mut wide: Vec<u16> = path.as_os_str().encode_wide().collect();
    wide.push(0);
    let mut free_bytes_available: u64 = 0;
    // SAFETY: `wide` is a NUL-terminated UTF-16 path kept alive across the call,
    // `free_bytes_available` is a valid writable u64 out-pointer, and the remaining
    // optional output pointers may be null per the Win32 GetDiskFreeSpaceExW contract.
    let ok = unsafe {
        GetDiskFreeSpaceExW(
            wide.as_ptr(),
            &raw mut free_bytes_available,
            ptr::null_mut(),
            ptr::null_mut(),
        )
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(free_bytes_available)
}
