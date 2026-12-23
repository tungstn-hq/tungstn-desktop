#![expect(non_snake_case, non_camel_case_types)]
#![cfg_attr(not(any(test, feature = "bundled-sqlcipher-aws-lc")), no_std)]
// force linking to openssl
#[cfg(feature = "bundled-sqlcipher-vendored-openssl")]
extern crate openssl_sys;

pub use self::error::*;

use core::mem;

mod error;
#[cfg(feature = "bundled-sqlcipher-aws-lc")]
mod sqlcipher_awslc;

// Retain the custom SQLCipher provider entrypoint across LTO and archive linking
// because it is called directly by the bundled `sqlcipher.c` translation unit.
#[cfg(feature = "bundled-sqlcipher-aws-lc")]
#[used]
static _KEEP_SQLCIPHER_AWSLC_SETUP: unsafe extern "C" fn(
    *mut sqlcipher_awslc::SqlcipherProvider,
) -> core::ffi::c_int = sqlcipher_awslc::sqlcipher_awslc_setup;

#[must_use]
pub fn SQLITE_STATIC() -> sqlite3_destructor_type {
    None
}

#[must_use]
pub fn SQLITE_TRANSIENT() -> sqlite3_destructor_type {
    Some(unsafe { mem::transmute::<isize, unsafe extern "C" fn(*mut core::ffi::c_void)>(-1_isize) })
}

#[allow(dead_code, clippy::all)]
mod bindings {
    include!(concat!(env!("OUT_DIR"), "/bindgen.rs"));
}
pub use bindings::*;

impl Default for sqlite3_vtab {
    fn default() -> Self {
        unsafe { mem::zeroed() }
    }
}

impl Default for sqlite3_vtab_cursor {
    fn default() -> Self {
        unsafe { mem::zeroed() }
    }
}
