//! Runtime dynamic loader for `libnvidia-encode.so.1` (Linux) and `nvEncodeAPI64.dll` (Windows).
//!
//! Zero `DT_NEEDED` or static PE imports are ever emitted. Loaded handles live for the duration
//! of the process via [`OnceLock`] so NVIDIA driver libraries are never unloaded mid-process.

use std::sync::{Mutex, OnceLock};

use crate::{
    error::{NvencError, map_status},
    ffi::{boxed_zeroed, sys},
};

/// Process-global serialization lock guarding `NvEncodeAPICreateInstance` +
/// `nvEncOpenEncodeSessionEx` together against driver-global version state races
/// (`NV_ENC_ERR_INVALID_VERSION`).
pub(crate) static NVENC_INIT_LOCK: Mutex<()> = Mutex::new(());

static LOADED_LIBRARY: OnceLock<Result<NvencLibrary, NvencError>> = OnceLock::new();

/// Process-lifetime handle to the dynamically loaded NVIDIA NvEncodeAPI 12.1 library.
pub struct NvencLibrary {
    create_instance: sys::PFN_NvEncodeAPICreateInstance,
    max_major: u32,
    max_minor: u32,
}

// SAFETY: `NvencLibrary` only stores immutable resolved function pointers from a library handle
// that is intentionally never unloaded for the lifetime of the process.
unsafe impl Send for NvencLibrary {}
// SAFETY: `NvencLibrary` contains no interior mutability; session creation is externally guarded
// by `NVENC_INIT_LOCK`.
unsafe impl Sync for NvencLibrary {}

impl std::fmt::Debug for NvencLibrary {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("NvencLibrary")
            .field("driver_max_major", &self.max_major)
            .field("driver_max_minor", &self.max_minor)
            .finish()
    }
}

impl NvencLibrary {
    /// Dynamically loads the platform NVENC runtime library and verifies driver support for
    /// NvEncodeAPI 12.1 (`>= 0xC1`).
    ///
    /// Results are cached for the lifetime of the process; driver handles are never unloaded.
    pub fn load() -> Result<&'static Self, NvencError> {
        match LOADED_LIBRARY.get_or_init(load_uncached) {
            Ok(library) => Ok(library),
            Err(error) => Err(error.clone()),
        }
    }

    /// Maximum `(major, minor)` NvEncodeAPI version reported by the installed NVIDIA driver.
    pub const fn driver_max_api_version(&self) -> (u32, u32) {
        (self.max_major, self.max_minor)
    }

    /// Populates a fresh heap-allocated `NV_ENCODE_API_FUNCTION_LIST` for API 12.1.
    ///
    /// Callers must hold [`NVENC_INIT_LOCK`] across both this call and `nvEncOpenEncodeSessionEx`.
    pub(crate) fn create_function_list(
        &self,
    ) -> Result<Box<sys::NV_ENCODE_API_FUNCTION_LIST>, NvencError> {
        let mut table = boxed_zeroed::<sys::NV_ENCODE_API_FUNCTION_LIST>();
        table.version = sys::NV_ENCODE_API_FUNCTION_LIST_VER;
        // SAFETY: `self.create_instance` is a verified symbol from the process-lifetime NVENC
        // library and `table` is a valid heap-allocated `NV_ENCODE_API_FUNCTION_LIST` with
        // `version == NV_ENCODE_API_FUNCTION_LIST_VER`.
        let status = unsafe { (self.create_instance)(std::ptr::from_mut(&mut *table)) };
        if status != sys::NV_ENC_SUCCESS {
            return Err(map_status("NvEncodeAPICreateInstance", status, None));
        }
        Ok(table)
    }
}

/// Validates a packed driver max version returned by `NvEncodeAPIGetMaxSupportedVersion`.
#[cfg(any(target_os = "linux", target_os = "windows", test))]
pub(crate) fn check_driver_max_version(packed_version: u32) -> Result<(u32, u32), NvencError> {
    let max_major = packed_version >> 4;
    let max_minor = packed_version & 0xF;
    if packed_version < sys::MIN_DRIVER_MAX_VERSION {
        return Err(NvencError::UnsupportedDriverApi {
            max_major,
            max_minor,
        });
    }
    Ok((max_major, max_minor))
}

#[cfg(target_os = "linux")]
fn load_uncached() -> Result<NvencLibrary, NvencError> {
    use std::ffi::c_void;

    // SAFETY: `c"libnvidia-encode.so.1"` is a static NUL-terminated string; `RTLD_LAZY | RTLD_LOCAL`
    // avoids global symbol pollution and we intentionally never `dlclose` NVIDIA driver libraries.
    let handle = unsafe {
        libc::dlopen(
            c"libnvidia-encode.so.1".as_ptr(),
            libc::RTLD_LAZY | libc::RTLD_LOCAL,
        )
    };
    if handle.is_null() {
        let reason = linux_dlerror().unwrap_or_else(|| "dlopen returned null".to_owned());
        return Err(NvencError::LibraryNotFound(format!(
            "libnvidia-encode.so.1: {reason}"
        )));
    }

    let get_max_raw = resolve_linux_symbol(handle, c"NvEncodeAPIGetMaxSupportedVersion")?;
    let create_raw = resolve_linux_symbol(handle, c"NvEncodeAPICreateInstance")?;

    // SAFETY: `dlsym` returned non-null function symbols matching NVENC C ABI prototypes from
    // `nvEncodeAPI.h`.
    let get_max: sys::PFN_NvEncodeAPIGetMaxSupportedVersion = unsafe {
        std::mem::transmute::<*mut c_void, sys::PFN_NvEncodeAPIGetMaxSupportedVersion>(get_max_raw)
    };
    // SAFETY: `dlsym` returned a non-null `NvEncodeAPICreateInstance` symbol.
    let create_instance: sys::PFN_NvEncodeAPICreateInstance = unsafe {
        std::mem::transmute::<*mut c_void, sys::PFN_NvEncodeAPICreateInstance>(create_raw)
    };

    verify_and_build(get_max, create_instance)
}

#[cfg(target_os = "linux")]
fn resolve_linux_symbol(
    handle: *mut std::ffi::c_void,
    name: &std::ffi::CStr,
) -> Result<*mut std::ffi::c_void, NvencError> {
    // SAFETY: `handle` is a valid non-null dlopen handle and `name` is a static NUL-terminated string.
    let sym = unsafe { libc::dlsym(handle, name.as_ptr()) };
    if sym.is_null() {
        let reason = linux_dlerror().unwrap_or_else(|| "symbol not found".to_owned());
        return Err(NvencError::LibraryNotFound(format!(
            "{}: {reason}",
            name.to_string_lossy()
        )));
    }
    Ok(sym)
}

#[cfg(target_os = "linux")]
fn linux_dlerror() -> Option<String> {
    // SAFETY: `dlerror` returns either null or a thread-local NUL-terminated error string.
    let ptr = unsafe { libc::dlerror() };
    if ptr.is_null() {
        None
    } else {
        // SAFETY: non-null `dlerror` string is NUL-terminated for the current call.
        Some(
            unsafe { std::ffi::CStr::from_ptr(ptr) }
                .to_string_lossy()
                .into_owned(),
        )
    }
}

#[cfg(target_os = "windows")]
fn load_uncached() -> Result<NvencLibrary, NvencError> {
    use windows::{
        Win32::System::LibraryLoader::{
            GetProcAddress, LOAD_LIBRARY_SEARCH_SYSTEM32, LoadLibraryExW,
        },
        core::{PCSTR, w},
    };

    // SAFETY: `w!("nvEncodeAPI64.dll")` is a static UTF-16 literal; restricting search to System32
    // prevents DLL hijacking, and we intentionally keep the HMODULE loaded for process lifetime.
    let module =
        unsafe { LoadLibraryExW(w!("nvEncodeAPI64.dll"), None, LOAD_LIBRARY_SEARCH_SYSTEM32) }
            .map_err(|error| NvencError::LibraryNotFound(format!("nvEncodeAPI64.dll: {error}")))?;

    // SAFETY: `module` is a valid loaded HMODULE and symbol names are static NUL-terminated ASCII.
    let get_max_raw = unsafe {
        GetProcAddress(
            module,
            PCSTR::from_raw(c"NvEncodeAPIGetMaxSupportedVersion".as_ptr().cast()),
        )
    }
    .ok_or_else(|| {
        NvencError::LibraryNotFound("missing NvEncodeAPIGetMaxSupportedVersion".to_owned())
    })?;
    // SAFETY: `module` is a valid loaded HMODULE and symbol name is static NUL-terminated ASCII.
    let create_raw = unsafe {
        GetProcAddress(
            module,
            PCSTR::from_raw(c"NvEncodeAPICreateInstance".as_ptr().cast()),
        )
    }
    .ok_or_else(|| NvencError::LibraryNotFound("missing NvEncodeAPICreateInstance".to_owned()))?;

    // SAFETY: `GetProcAddress` returned exact `nvEncodeAPI64.dll` entry-point pointers matching
    // `nvEncodeAPI.h` `NVENCAPI` (`extern "system"`) signatures.
    let get_max: sys::PFN_NvEncodeAPIGetMaxSupportedVersion =
        unsafe { std::mem::transmute(get_max_raw) };
    // SAFETY: `GetProcAddress` returned exact `NvEncodeAPICreateInstance` entry-point pointer.
    let create_instance: sys::PFN_NvEncodeAPICreateInstance =
        unsafe { std::mem::transmute(create_raw) };

    verify_and_build(get_max, create_instance)
}

#[cfg(not(any(target_os = "linux", target_os = "windows")))]
fn load_uncached() -> Result<NvencLibrary, NvencError> {
    Err(NvencError::LibraryNotFound(
        "NVENC is only supported on Linux and Windows".to_owned(),
    ))
}

#[cfg(any(target_os = "linux", target_os = "windows"))]
fn verify_and_build(
    get_max: sys::PFN_NvEncodeAPIGetMaxSupportedVersion,
    create_instance: sys::PFN_NvEncodeAPICreateInstance,
) -> Result<NvencLibrary, NvencError> {
    let mut max_ver = 0_u32;
    // SAFETY: `get_max` is a verified entry point writing one `u32` into `max_ver`.
    let status = unsafe { get_max(&raw mut max_ver) };
    if status != sys::NV_ENC_SUCCESS {
        return Err(map_status(
            "NvEncodeAPIGetMaxSupportedVersion",
            status,
            None,
        ));
    }
    let (max_major, max_minor) = check_driver_max_version(max_ver)?;
    tracing::debug!(
        driver_max_major = max_major,
        driver_max_minor = max_minor,
        "loaded NVENC runtime library (API 12.1)"
    );
    Ok(NvencLibrary {
        create_instance,
        max_major,
        max_minor,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn driver_version_gate_requires_12_1_and_accepts_forward_compatible_drivers() {
        assert_eq!(check_driver_max_version(0xC1), Ok((12, 1)));
        assert_eq!(check_driver_max_version(0xC2), Ok((12, 2)));
        assert_eq!(check_driver_max_version(0xD0), Ok((13, 0)));
        assert_eq!(
            check_driver_max_version(0xC0),
            Err(NvencError::UnsupportedDriverApi {
                max_major: 12,
                max_minor: 0,
            })
        );
        assert_eq!(
            check_driver_max_version(0xB1),
            Err(NvencError::UnsupportedDriverApi {
                max_major: 11,
                max_minor: 1,
            })
        );
    }

    #[cfg(not(any(target_os = "linux", target_os = "windows")))]
    #[test]
    fn loader_fails_closed_on_unsupported_platforms() {
        assert!(matches!(
            NvencLibrary::load(),
            Err(NvencError::LibraryNotFound(_))
        ));
    }
}
