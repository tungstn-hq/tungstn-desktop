//! COM/WinRT and Media Foundation initialization is confined to the owning native thread.
#![allow(unsafe_code, reason = "balanced native runtime initialization")]
use crate::WindowsVideoError;
use windows::Win32::{
    Media::MediaFoundation::{MF_VERSION, MFSTARTUP_FULL, MFShutdown, MFStartup},
    System::WinRT::{RO_INIT_MULTITHREADED, RoInitialize, RoUninitialize},
};

pub(crate) struct Runtime(std::marker::PhantomData<std::rc::Rc<()>>);
impl Runtime {
    pub(crate) fn new() -> Result<Self, WindowsVideoError> {
        // SAFETY: each owner initializes and balances its own apartment, never transfers it.
        unsafe {
            RoInitialize(RO_INIT_MULTITHREADED)?;
        }
        // SAFETY: apartment has initialized; full MF runtime is required by hardware MFTs.
        if let Err(error) = unsafe { MFStartup(MF_VERSION, MFSTARTUP_FULL) } {
            // SAFETY: balances the successful RoInitialize above.
            unsafe {
                RoUninitialize();
            }
            return Err(error.into());
        }
        Ok(Self(std::marker::PhantomData))
    }
}
impl Drop for Runtime {
    fn drop(&mut self) {
        // SAFETY: owner lives on this thread and drops after all codec/capture COM owners.
        unsafe {
            let _ = MFShutdown();
            RoUninitialize();
        }
    }
}
