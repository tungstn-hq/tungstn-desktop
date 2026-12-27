//! Audited FFI containment boundary for NVIDIA NvEncodeAPI 12.1.
//!
//! All `unsafe` code in `tungstn-nvenc` is strictly isolated inside this module tree.

#![allow(
    unsafe_code,
    reason = "contained NVENC 12.1 C ABI declarations, runtime dlopen/LoadLibraryExW loader, and FFI backend"
)]

use std::alloc::{Layout, alloc_zeroed, handle_alloc_error};

pub(crate) mod backend;
pub(crate) mod loader;
pub(crate) mod sys;

/// Marker trait for `#[repr(C)]` POD FFI structures where an all-zero bit pattern is valid.
///
/// # Safety
/// Every field of an implementing type must accept all-zero bytes as a valid initialized value.
pub(crate) unsafe trait Zeroable: Sized {}

/// Allocates a zero-initialized `Box<T>` directly on the heap without placing a temporary `T`
/// on the caller's stack (preventing `clippy::large_stack_frames` on multi-kilobyte NVENC structs).
pub(crate) fn boxed_zeroed<T: Zeroable>() -> Box<T> {
    let layout = Layout::new::<T>();
    assert!(
        layout.size() > 0,
        "Zeroable FFI struct must be non-zero sized"
    );
    // SAFETY: `layout` has non-zero size and alignment matching `T`; `T: Zeroable` guarantees
    // all-zero bytes are a valid bit pattern for `T`; null allocation immediately aborts via
    // `handle_alloc_error`, and the returned pointer is uniquely owned by the constructed `Box<T>`.
    unsafe {
        let ptr = alloc_zeroed(layout);
        if ptr.is_null() {
            handle_alloc_error(layout);
        }
        Box::from_raw(ptr.cast::<T>())
    }
}

/// Copies a `Zeroable` POD struct in place without creating a stack temporary.
pub(crate) fn copy_pod<T: Zeroable>(dst: &mut T, src: &T) {
    // SAFETY: `dst` and `src` are valid, properly aligned, non-overlapping references to `T`,
    // and `T` is a plain-old-data C struct with no Drop glue or aliasing invariants.
    unsafe {
        std::ptr::copy_nonoverlapping(std::ptr::from_ref(src), std::ptr::from_mut(dst), 1);
    }
}

/// Overwrites a `Zeroable` POD struct with all-zero bytes in place without creating a stack temporary.
pub(crate) fn zero_pod<T: Zeroable>(dst: &mut T) {
    // SAFETY: `dst` is a valid, properly aligned mutable reference to `T`, and `T: Zeroable`
    // guarantees all-zero bytes are a valid bit pattern for `T`.
    unsafe {
        std::ptr::write_bytes(std::ptr::from_mut(dst), 0, 1);
    }
}
