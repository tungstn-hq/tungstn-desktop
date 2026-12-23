//! Presentation diagnostics shared by native receive transports.
use std::sync::{Arc, Mutex};
use tungstn_media::VideoPresentationDiagnostics;

#[derive(Clone, Default)]
pub(super) struct PresentationTelemetry(Arc<Mutex<VideoPresentationDiagnostics>>);

impl PresentationTelemetry {
    pub(super) fn update(&self, change: impl FnOnce(&mut VideoPresentationDiagnostics)) {
        change(
            &mut self
                .0
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner),
        );
    }
    pub(super) fn snapshot(&self) -> VideoPresentationDiagnostics {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }
}
