use std::sync::Arc;

use matrix_sdk::encryption::recovery::IdentityResetHandle;
use parking_lot::RwLock;

enum VerificationCoordinatorState {
    Active {
        identity: Option<Arc<IdentityResetHandle>>,
    },
    Closed,
}

fn take_if_current<T>(slot: &mut Option<Arc<T>>, expected: &Arc<T>) -> Option<Arc<T>> {
    if slot
        .as_ref()
        .is_some_and(|current| Arc::ptr_eq(current, expected))
    {
        slot.take()
    } else {
        None
    }
}

/// Reset handles retired with one authenticated client runtime.
///
/// The field intentionally remains opaque. Dropping this value releases the
/// SDK identity-reset handle without implicitly cancelling the SDK operation.
#[derive(Default)]
pub(crate) struct RetiredVerificationResets {
    _identity: Option<Arc<IdentityResetHandle>>,
}

/// Owns verification reset operations for one exact client generation.
pub(crate) struct VerificationCoordinator {
    state: RwLock<VerificationCoordinatorState>,
    recovery_write: tokio::sync::Mutex<()>,
}

impl VerificationCoordinator {
    pub(crate) fn new() -> Self {
        Self {
            state: RwLock::new(VerificationCoordinatorState::Active { identity: None }),
            recovery_write: tokio::sync::Mutex::new(()),
        }
    }

    /// Serialize recovery mutations for this generation, including their fresh
    /// precondition checks. Queued work cannot start after runtime retirement.
    pub(crate) async fn lock_recovery(
        &self,
    ) -> crate::error::Result<tokio::sync::MutexGuard<'_, ()>> {
        let guard = self.recovery_write.lock().await;
        if matches!(*self.state.read(), VerificationCoordinatorState::Closed) {
            return Err(super::VerificationError::VerificationCoordinatorClosed.into());
        }
        Ok(guard)
    }

    pub(crate) fn identity(&self) -> Option<Arc<IdentityResetHandle>> {
        match &*self.state.read() {
            VerificationCoordinatorState::Active { identity, .. } => identity.clone(),
            VerificationCoordinatorState::Closed => None,
        }
    }

    pub(crate) fn store_identity(&self, handle: Arc<IdentityResetHandle>) {
        match &mut *self.state.write() {
            VerificationCoordinatorState::Active { identity, .. } => {
                *identity = Some(handle);
            }
            VerificationCoordinatorState::Closed => {}
        }
    }

    pub(crate) fn take_identity(&self) -> Option<Arc<IdentityResetHandle>> {
        match &mut *self.state.write() {
            VerificationCoordinatorState::Active { identity, .. } => identity.take(),
            VerificationCoordinatorState::Closed => None,
        }
    }

    pub(crate) fn take_identity_if(
        &self,
        expected: &Arc<IdentityResetHandle>,
    ) -> Option<Arc<IdentityResetHandle>> {
        match &mut *self.state.write() {
            VerificationCoordinatorState::Active { identity, .. } => {
                take_if_current(identity, expected)
            }
            VerificationCoordinatorState::Closed => None,
        }
    }

    pub(crate) fn close_and_take(&self) -> RetiredVerificationResets {
        let mut state = self.state.write();
        match std::mem::replace(&mut *state, VerificationCoordinatorState::Closed) {
            VerificationCoordinatorState::Active { identity } => RetiredVerificationResets {
                _identity: identity,
            },
            VerificationCoordinatorState::Closed => RetiredVerificationResets::default(),
        }
    }

    #[cfg(test)]
    pub(crate) fn is_closed_for_test(&self) -> bool {
        matches!(*self.state.read(), VerificationCoordinatorState::Closed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn close_is_idempotent_and_hides_all_slots() {
        let coordinator = VerificationCoordinator::new();
        assert!(!coordinator.is_closed_for_test());

        drop(coordinator.close_and_take());
        assert!(coordinator.is_closed_for_test());
        assert!(coordinator.identity().is_none());

        drop(coordinator.close_and_take());
        assert!(coordinator.is_closed_for_test());
    }

    #[test]
    fn conditional_take_preserves_a_newer_handle() {
        let first = Arc::new(1);
        let second = Arc::new(2);
        let mut slot = Some(second.clone());

        assert!(take_if_current(&mut slot, &first).is_none());
        assert!(
            slot.as_ref()
                .is_some_and(|current| Arc::ptr_eq(current, &second))
        );

        let removed =
            take_if_current(&mut slot, &second).expect("current handle should be removed");
        assert!(Arc::ptr_eq(&removed, &second));
        assert!(slot.is_none());
    }
}
