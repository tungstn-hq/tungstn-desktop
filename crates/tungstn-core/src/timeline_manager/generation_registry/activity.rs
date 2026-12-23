//! Generation-scoped authority for accepting timeline output.

use std::sync::Arc;

use parking_lot::RwLock;
use tokio_util::sync::CancellationToken;

/// Shared delivery authority for one reserved generation.
///
/// The read guard is held through each accepted enqueue/emission. Deactivation
/// therefore waits for already accepted work and prevents later stale output.
#[derive(Clone, Debug)]
pub(in crate::timeline_manager) struct TimelineActivity {
    active: Arc<RwLock<bool>>,
    retired: CancellationToken,
    #[cfg(test)]
    deactivation_started: Arc<parking_lot::Mutex<Option<std::sync::mpsc::Sender<()>>>>,
}

impl TimelineActivity {
    pub(super) fn inactive() -> Self {
        Self {
            active: Arc::new(RwLock::new(false)),
            retired: CancellationToken::new(),
            #[cfg(test)]
            deactivation_started: Arc::new(parking_lot::Mutex::new(None)),
        }
    }

    pub(in crate::timeline_manager) fn retirement(&self) -> CancellationToken {
        self.retired.clone()
    }

    pub(in crate::timeline_manager) fn run_if_active<R>(
        &self,
        run: impl FnOnce() -> R,
    ) -> Option<R> {
        let active = self.active.read();
        (*active).then(run)
    }

    pub(super) fn activate(&self) {
        *self.active.write() = true;
    }

    pub(super) fn deactivate(&self) {
        #[cfg(test)]
        if let Some(started) = self.deactivation_started.lock().take() {
            let _ = started.send(());
        }
        *self.active.write() = false;
        self.retired.cancel();
    }

    pub(super) fn same_authority(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.active, &other.active)
    }

    #[cfg(test)]
    pub(in crate::timeline_manager) fn active_for_test() -> Self {
        let activity = Self::inactive();
        activity.activate();
        activity
    }

    #[cfg(test)]
    pub(in crate::timeline_manager) fn deactivate_for_test(&self) {
        self.deactivate();
    }

    #[cfg(test)]
    pub(super) fn is_active(&self) -> bool {
        *self.active.read()
    }

    #[cfg(test)]
    pub(super) fn notify_when_deactivation_starts(&self, started: std::sync::mpsc::Sender<()>) {
        *self.deactivation_started.lock() = Some(started);
    }
}
