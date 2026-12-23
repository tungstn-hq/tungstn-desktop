//! Each candidate gets one attempt per SDK decoder lifetime. FFmpeg validates the actual
//! bitstream's codec/profile/depth/size when it initializes its hardware frame context.
//! A failure there advances to another device at a keyframe boundary, not straight to CPU.

use std::{
    collections::VecDeque,
    sync::{Mutex, OnceLock},
};

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Candidate {
    pub backend: String,
    pub device: String,
}

pub(super) fn candidates(codec: &str) -> VecDeque<Candidate> {
    let nodes = std::fs::read_dir("/dev/dri")
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| {
            path.file_name()
                .is_some_and(|name| name.to_string_lossy().starts_with("renderD"))
        })
        .map(|path| path.to_string_lossy().into_owned());
    // CUDA's default selects only one device. Explicit indices allow the driver to reject an
    // unavailable index without preventing a later GPU from decoding this profile.
    let nvidia_count = std::fs::read_dir("/proc/driver/nvidia/gpus")
        .map(|entries| entries.flatten().count())
        .unwrap_or(1)
        .clamp(1, 16);
    let mut choices = ordered(codec, nodes, nvidia_count);
    if let Some(preferred) = preferred_device()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .as_ref()
        && let Some(index) = choices.iter().position(|candidate| candidate == preferred)
        && let Some(candidate) = choices.remove(index)
    {
        choices.push_front(candidate);
    }
    choices
}

fn ordered(
    codec: &str,
    nodes: impl Iterator<Item = String>,
    nvidia_count: usize,
) -> VecDeque<Candidate> {
    let mut nodes = nodes.collect::<Vec<_>>();
    nodes.sort();
    nodes.dedup();
    let mut choices = nodes
        .into_iter()
        .map(|device| Candidate {
            backend: "vaapi".into(),
            device,
        })
        .collect::<VecDeque<_>>();
    choices.extend((0..nvidia_count).map(|index| Candidate {
        backend: "cuda".into(),
        device: index.to_string(),
    }));
    // The built-in FFmpeg AV1 decoder requires hardware; the SDK retains its dav1d fallback.
    if codec == "h264" {
        choices.push_back(Candidate {
            backend: "software".into(),
            device: String::new(),
        });
    }
    choices
}

fn preferred_device() -> &'static Mutex<Option<Candidate>> {
    static DEVICE: OnceLock<Mutex<Option<Candidate>>> = OnceLock::new();
    DEVICE.get_or_init(Mutex::default)
}

pub(super) fn record_import(backend: &str, device: &str) {
    if backend == "vaapi" || backend == "cuda" {
        *preferred_device()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(Candidate {
            backend: backend.into(),
            device: device.into(),
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_profile_failure_exhausts_other_devices_before_software_without_retrying_failed_nodes() {
        let mut choices = ordered(
            "h264",
            ["renderD129", "renderD128", "renderD128"]
                .map(String::from)
                .into_iter(),
            2,
        );
        assert_eq!(choices.pop_front().expect("first GPU").device, "renderD128");
        assert_eq!(
            choices.pop_front().expect("alternative GPU").device,
            "renderD129"
        );
        for index in 0..2 {
            let candidate = choices.pop_front().expect("CUDA GPU");
            assert_eq!(candidate.backend, "cuda");
            assert_eq!(candidate.device, index.to_string());
        }
        assert_eq!(
            choices.pop_front().expect("software fallback").backend,
            "software"
        );
        assert!(choices.pop_front().is_none());
        assert!(
            ordered("av1", std::iter::empty(), 1)
                .iter()
                .all(|candidate| candidate.backend != "software")
        );
    }
}
