#![allow(
    unsafe_code,
    reason = "Mach receive rights and IOSurface capabilities are isolated in this presentation-only Node adapter"
)]

mod receiver;
mod wire;

use std::sync::Arc;

use napi::{Result, Status, threadsafe_function::ThreadsafeFunction};
use napi_derive::napi;

pub(crate) use receiver::ReceiverState;
pub(crate) use wire::NativePresentationFrame;

pub(crate) type PresentationCallback =
    ThreadsafeFunction<NativePresentationFrame, (), NativePresentationFrame, Status, false, true>;

#[napi]
pub struct MacosPresentationReceiver {
    state: Arc<ReceiverState>,
}

#[napi]
impl MacosPresentationReceiver {
    #[napi(constructor)]
    pub fn new(service_name: String, nonce_hex: String) -> Result<Self> {
        Ok(Self {
            state: Arc::new(ReceiverState::new(service_name, nonce_hex)?),
        })
    }

    #[napi]
    pub fn set_expected_pid(&self, pid: u32) {
        self.state.set_expected_pid(pid);
    }

    #[napi]
    pub fn start(&self, callback: PresentationCallback) -> Result<()> {
        self.state.start(callback)
    }

    #[napi]
    pub fn release(&self, frame_token: String) -> Result<()> {
        self.state.release(&frame_token)
    }

    #[napi]
    pub fn close(&self) -> Result<()> {
        self.state.close()
    }
}

impl Drop for MacosPresentationReceiver {
    fn drop(&mut self) {
        let _ = self.state.close();
    }
}
