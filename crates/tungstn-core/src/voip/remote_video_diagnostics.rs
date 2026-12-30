//! Generation-owned receive telemetry. Registry entries are weak: statistics never keep a
//! decoder, GPU surface or retired receiver alive.

use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex, OnceLock, Weak,
        atomic::{AtomicU64, Ordering},
    },
};
use tungstn_media::VideoDecoderDiagnostics;
#[cfg(any(target_os = "linux", test))]
use tungstn_media_presentation_protocol::decode;

type Registry = Mutex<HashMap<String, Weak<DecoderTelemetry>>>;

fn registry() -> &'static Registry {
    static REGISTRY: OnceLock<Registry> = OnceLock::new();
    REGISTRY.get_or_init(Mutex::default)
}

pub(super) struct DecoderTelemetry {
    name: String,
    data: Mutex<VideoDecoderDiagnostics>,
}

impl DecoderTelemetry {
    pub(super) fn new() -> Arc<Self> {
        static NEXT: AtomicU64 = AtomicU64::new(1);
        let id = NEXT.fetch_add(1, Ordering::Relaxed).to_string();
        let name = format!(
            "{} worker #{id}",
            if cfg!(target_os = "windows") {
                "Windows D3D11"
            } else {
                "FFmpeg"
            }
        );
        let telemetry = Arc::new(Self {
            name: name.clone(),
            data: Mutex::new(VideoDecoderDiagnostics {
                id,
                ..Default::default()
            }),
        });
        let mut entries = registry()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        entries.retain(|_, value| value.strong_count() > 0);
        entries.insert(name, Arc::downgrade(&telemetry));
        telemetry
    }

    pub(super) fn name(&self) -> String {
        self.name.clone()
    }

    pub(super) fn update(&self, change: impl FnOnce(&mut VideoDecoderDiagnostics)) {
        change(
            &mut self
                .data
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner),
        );
    }

    #[cfg(any(target_os = "linux", test))]
    pub(super) fn worker_sample(&self, stats: decode::Diagnostics) {
        self.update(|data| {
            data.hardware_decoding = stats.hardware_decoded;
            data.waiting_for_keyframe = stats.waiting_for_keyframe;
            data.inputs = stats.inputs;
            data.decoded = stats.decoded;
            data.outputs = stats.outputs;
            data.dropped = stats.dropped;
            data.decode_failures = stats.decode_failures;
            data.export_failures = stats.export_failures;
            data.preparation_failures = stats.preparation_failures;
            data.live_leases = stats.live_leases;
            data.live_fds = stats.live_fds;
            data.live_bytes = stats.live_bytes;
            if stats.export_failures > 0 && data.fallback_reason.is_none() {
                data.fallback_reason = Some("surface_export_unavailable".into());
            } else if stats.preparation_failures > 0 && data.fallback_reason.is_none() {
                data.fallback_reason = Some("surface_preparation_unavailable".into());
            }
        });
    }
}

pub(super) fn decoder_snapshot(name: &str) -> Option<VideoDecoderDiagnostics> {
    let entries = registry()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let telemetry = entries.get(name).and_then(Weak::upgrade).or_else(|| {
        let fallback_key = name
            .split_once(" (fallback from: ")
            .and_then(|(_, rest)| rest.strip_suffix(')'))?;
        entries.get(fallback_key)?.upgrade()
    })?;
    let snapshot = telemetry
        .data
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .clone();
    Some(snapshot)
}

#[cfg(target_os = "linux")]
pub(super) use super::remote_video_telemetry::PresentationTelemetry;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn telemetry_does_not_retarget_or_retain_a_replaced_decoder() {
        let first = DecoderTelemetry::new();
        let first_name = first.name();
        first.worker_sample(decode::Diagnostics {
            hardware_decoded: Some(false),
            outputs: 1,
            ..Default::default()
        });
        let second = DecoderTelemetry::new();
        assert_ne!(first_name, second.name());
        assert_eq!(
            decoder_snapshot(&first_name)
                .expect("live decoder")
                .hardware_decoding,
            Some(false)
        );
        assert_eq!(
            decoder_snapshot(&second.name())
                .expect("uninitialized decoder")
                .hardware_decoding,
            None
        );
        drop(first);
        assert!(decoder_snapshot(&first_name).is_none());
    }
}
