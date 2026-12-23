use std::sync::{Mutex, mpsc};
use std::time::{Duration, Instant};

use super::HelperOutput;

#[derive(Debug)]
pub(super) struct RecordingState {
    id: u64,
    deadline: Instant,
    modifier_candidate: Option<String>,
}

pub(super) fn begin_recording(
    recording: &Mutex<Option<RecordingState>>,
    output_tx: &mpsc::Sender<HelperOutput>,
    id: u64,
    timeout: Duration,
) {
    let superseded = recording
        .lock()
        .expect("recording state poisoned")
        .replace(RecordingState {
            id,
            deadline: Instant::now() + timeout,
            modifier_candidate: None,
        });
    if let Some(superseded) = superseded {
        let _ = output_tx.send(HelperOutput::RecordResult {
            id: superseded.id,
            shortcut: None,
        });
    }
}

pub(super) fn set_modifier_candidate(
    recording: &Mutex<Option<RecordingState>>,
    modifier: Option<&str>,
) {
    let mut recording = recording.lock().expect("recording state poisoned");
    if let Some(recording) = recording.as_mut() {
        recording.modifier_candidate = modifier.map(str::to_owned);
    }
}

pub(super) fn complete_modifier_recording(
    recording: &Mutex<Option<RecordingState>>,
    output_tx: &mpsc::Sender<HelperOutput>,
    modifier: &str,
) {
    let mut recording = recording.lock().expect("recording state poisoned");
    if recording
        .as_ref()
        .and_then(|recording| recording.modifier_candidate.as_deref())
        != Some(modifier)
    {
        return;
    }
    let Some(recording) = recording.take() else {
        return;
    };
    let _ = output_tx.send(HelperOutput::RecordResult {
        id: recording.id,
        shortcut: (Instant::now() < recording.deadline).then(|| modifier.to_owned()),
    });
}

pub(super) fn complete_recording(
    recording: &Mutex<Option<RecordingState>>,
    output_tx: &mpsc::Sender<HelperOutput>,
    shortcut: String,
) {
    let Some(recording) = recording.lock().expect("recording state poisoned").take() else {
        return;
    };
    let _ = output_tx.send(HelperOutput::RecordResult {
        id: recording.id,
        shortcut: (Instant::now() < recording.deadline).then_some(shortcut),
    });
}

pub(super) fn expire_recording_if_needed(
    recording: &Mutex<Option<RecordingState>>,
    output_tx: &mpsc::Sender<HelperOutput>,
) -> bool {
    let expired = recording
        .lock()
        .expect("recording state poisoned")
        .take_if(|recording| Instant::now() >= recording.deadline);
    let Some(recording) = expired else {
        return false;
    };
    let _ = output_tx.send(HelperOutput::RecordResult {
        id: recording.id,
        shortcut: None,
    });
    true
}

pub(super) fn recording_timeout(recording: &Mutex<Option<RecordingState>>) -> Option<Duration> {
    recording
        .lock()
        .expect("recording state poisoned")
        .as_ref()
        .map(|recording| {
            recording
                .deadline
                .checked_duration_since(Instant::now())
                .unwrap_or(Duration::ZERO)
        })
}

#[cfg(test)]
mod tests {
    use std::sync::{Mutex, mpsc};
    use std::time::Duration;

    use super::begin_recording;
    use crate::HelperOutput;

    #[test]
    fn expired_record_drops_input_even_before_the_timer_is_polled() {
        let (output_tx, output_rx) = mpsc::channel();
        let recording = Mutex::new(None);
        begin_recording(&recording, &output_tx, 5, Duration::ZERO);
        super::complete_recording(&recording, &output_tx, "test".into());
        assert!(matches!(
            output_rx.try_recv(),
            Ok(HelperOutput::RecordResult {
                id: 5,
                shortcut: None
            })
        ));
    }

    #[test]
    fn new_recording_cancels_the_superseded_request() {
        let (output_tx, output_rx) = mpsc::channel();
        let recording = Mutex::new(None);

        begin_recording(&recording, &output_tx, 1, Duration::from_secs(5));
        assert!(matches!(
            output_rx.try_recv(),
            Err(mpsc::TryRecvError::Empty)
        ));
        begin_recording(&recording, &output_tx, 2, Duration::from_secs(5));

        match output_rx.recv_timeout(Duration::from_secs(1)) {
            Ok(HelperOutput::RecordResult { id, shortcut }) => {
                assert_eq!(id, 1);
                assert_eq!(shortcut, None);
            }
            output => panic!("superseded recording was not cancelled: {output:?}"),
        }
        assert_eq!(
            recording
                .lock()
                .expect("recording state poisoned")
                .as_ref()
                .map(|recording| recording.id),
            Some(2)
        );
    }
}
